// basehive: a single program on top of Postgres: multi-project API, auth, storage, realtime and panel.
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/beydah/basehive/internal/app"
)

func main() {
	cmd, out := "serve", os.Stdout
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	if cmd != "serve" {
		out = os.Stderr // the output of a command must stay clean
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(out, nil)))
	if cmd == "health" { // container health check
		c := http.Client{Timeout: 4 * time.Second}
		r, err := c.Get("http://127.0.0.1:8000/health")
		if err != nil || r.StatusCode != 200 {
			os.Exit(1)
		}
		return
	}
	if strings.HasPrefix(cmd, "update-") { // the helper on the host, see update.sh
		err := fmt.Errorf("unknown command: %s", cmd)
		switch cmd {
		case "update-wanted":
			err = app.UpdateWanted(os.Stdout)
		case "update-failed":
			err = app.UpdateFailed(os.Stdin)
		case "update-done":
			err = app.UpdateDone()
		}
		if err != nil {
			slog.Error("stopped", "error", err)
			os.Exit(1)
		}
		return
	}
	cfg, err := app.LoadConfig()
	if err != nil {
		slog.Error("configuration error", "error", err)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	switch cmd {
	case "serve":
		var again bool
		if again, err = serve(ctx, cfg); err == nil && again { // the address was changed in the panel
			slog.Info("starting again")
			var exe string
			if exe, err = os.Executable(); err == nil {
				err = syscall.Exec(exe, os.Args, os.Environ())
			}
		}
	case "reset-2fa": // the phone and the recovery codes are lost
		if len(os.Args) != 3 {
			err = errors.New("usage: basehive reset-2fa <username or email>")
		} else if err = app.ResetSecondFactor(ctx, cfg, os.Args[2]); err == nil {
			fmt.Println("The second step is turned off for this account.")
		}
	case "decrypt": // an encrypted copy from the bucket: basehive decrypt <copy.enc >copy
		err = app.DecryptCopy(cfg, os.Stdout, bufio.NewReader(os.Stdin))
	default:
		err = fmt.Errorf("unknown command: %s (serve, health, reset-2fa, decrypt, update-wanted, update-done, update-failed). Restores and imports run from the panel or the management API", cmd)
	}
	if err != nil {
		slog.Error("stopped", "error", err)
		os.Exit(1)
	}
}

// serve runs until the process is told to stop; again: it should start once more with new settings.
func serve(ctx context.Context, cfg *app.Config) (again bool, err error) {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	hub, h, err := app.NewHub(ctx, cfg)
	if err != nil {
		return false, err
	}
	server := func(addr string, h http.Handler) *http.Server {
		return &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 5 * time.Minute, IdleTimeout: 75 * time.Second, MaxHeaderBytes: 64 << 10}
	}
	servers := []*http.Server{server(cfg.Listen, h)}
	if cfg.Domain != "" { // ports 80 and 443 of the machine lead to these two
		cert, err := app.NewCertificate(cfg.Domain, cfg.ACME, cfg.DataDir)
		if err != nil {
			return false, err
		}
		secure := server(":8443", h)
		secure.TLSConfig = cert.TLS()
		secure.ErrorLog = log.New(io.Discard, "", 0) // the internet knocks with wrong names and old protocols all day
		servers = append(servers, server(":8080", cert.Port80()), secure)
		hub.Show(cert)
		go cert.Run(ctx)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		var wg sync.WaitGroup
		for _, s := range servers {
			wg.Go(func() { s.Shutdown(c) })
		}
		wg.Wait()
		hub.Close()
	}()
	slog.Info("basehive is ready", "address", cfg.Listen, "version", app.Version)
	failed := make(chan error, len(servers))
	for _, s := range servers {
		go func() {
			listen := s.ListenAndServe
			if s.TLSConfig != nil {
				listen = func() error { return s.ListenAndServeTLS("", "") }
			}
			if err := listen(); !errors.Is(err, http.ErrServerClosed) {
				failed <- err
			}
		}()
	}
	for {
		select {
		case err := <-failed:
			return false, err
		case <-hub.Again():
			again = true
			stop()
		case <-done:
			return again, nil
		}
	}
}
