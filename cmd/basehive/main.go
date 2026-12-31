// basehive: a single program on top of Postgres: multi-project API, auth, storage, realtime and panel.
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/beydah/basehive/internal/app"
)

func main() {
	cmd, log := "serve", os.Stdout
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	if cmd != "serve" {
		log = os.Stderr // the output of a command must stay clean
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(log, nil)))
	if cmd == "health" { // container health check
		c := http.Client{Timeout: 4 * time.Second}
		r, err := c.Get("http://127.0.0.1:8000/health")
		if err != nil || r.StatusCode != 200 {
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
		err = serve(ctx, cfg)
	case "reset-2fa": // the phone and the recovery codes are lost
		if len(os.Args) != 3 {
			err = errors.New("usage: basehive reset-2fa <username or email>")
		} else if err = app.ResetSecondFactor(ctx, cfg, os.Args[2]); err == nil {
			fmt.Println("The second step is turned off for this account.")
		}
	case "decrypt": // an encrypted copy from the bucket: basehive decrypt <copy.enc >copy
		err = app.DecryptCopy(cfg, os.Stdout, bufio.NewReader(os.Stdin))
	default:
		err = fmt.Errorf("unknown command: %s (serve, health, reset-2fa, decrypt). Restores and imports run from the panel or the management API", cmd)
	}
	if err != nil {
		slog.Error("stopped", "error", err)
		os.Exit(1)
	}
}

func serve(ctx context.Context, cfg *app.Config) error {
	hub, h, err := app.NewHub(ctx, cfg)
	if err != nil {
		return err
	}
	srv := &http.Server{Addr: cfg.Listen, Handler: h, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 5 * time.Minute, IdleTimeout: 75 * time.Second, MaxHeaderBytes: 64 << 10}
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		srv.Shutdown(c)
		hub.Close()
	}()
	slog.Info("basehive is ready", "address", cfg.Listen, "version", app.Version)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-done
	return nil
}
