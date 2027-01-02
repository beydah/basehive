package app

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"html"
	"log/slog"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type message struct {
	to, subject, text, html string
}

// mailer sends the emails of a project in the background: the answer to a request must not reveal
// by its duration whether an address has an account.
type mailer struct {
	queue   chan message
	pending atomic.Int64
	mu      sync.Mutex
	err     string
}

func newMailer() *mailer { return &mailer{queue: make(chan message, mostMails.PerIP)} }

func (m *mailer) lastError() string { m.mu.Lock(); defer m.mu.Unlock(); return m.err }

func (m *mailer) add(x message) {
	select {
	case m.queue <- x:
		m.pending.Add(1)
	default: // whoever asked is not told: the answer would show which addresses have an account
		m.mu.Lock()
		m.err = "too many emails are waiting, some were not sent"
		m.mu.Unlock()
		slog.Warn("mail queue is full, email dropped")
	}
}

func (m *mailer) run(ctx context.Context, s *Server) {
	for {
		select {
		case <-ctx.Done():
			return
		case x := <-m.queue:
			var err error
			for _, wait := range []time.Duration{0, 3 * time.Second, 15 * time.Second} {
				select {
				case <-ctx.Done():
					return
				case <-time.After(wait):
				}
				if err = sendMail(ctx, s.signInCfg.Load(), x); err == nil {
					break
				}
			}
			m.pending.Add(-1)
			m.mu.Lock()
			m.err = ""
			if err != nil {
				m.err = clipText(err.Error(), 300)
			}
			m.mu.Unlock()
			if err != nil { // neither the address nor the content is logged
				slog.Warn("email could not be sent", "project", s.project().Ref, "error", err)
			}
		}
	}
}

// loginAuth is the older LOGIN method that Microsoft 365 still asks for.
type loginAuth struct{ user, password string }

func (a loginAuth) Start(*smtp.ServerInfo) (string, []byte, error) { return "LOGIN", nil, nil }
func (a loginAuth) Next(ask []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	if strings.HasPrefix(strings.ToLower(string(ask)), "user") {
		return []byte(a.user), nil
	}
	return []byte(a.password), nil
}

func certificateProblem(host string, err error, now time.Time) error {
	var invalid x509.CertificateInvalidError
	var name x509.HostnameError
	var authority x509.UnknownAuthorityError
	switch {
	case errors.As(err, &invalid) && invalid.Reason == x509.Expired && invalid.Cert != nil:
		if now.Before(invalid.Cert.NotBefore) {
			return fmt.Errorf("the certificate of %s is not valid before %s", host, invalid.Cert.NotBefore.UTC().Format(time.DateOnly))
		}
		return fmt.Errorf("the certificate of %s ran out on %s", host, invalid.Cert.NotAfter.UTC().Format(time.DateOnly))
	case errors.As(err, &name):
		return fmt.Errorf("the certificate of %s was made for another name", host)
	case errors.As(err, &authority):
		return fmt.Errorf("the certificate of %s does not come from a known authority", host)
	}
	return fmt.Errorf("the certificate of %s is not valid", host)
}

// mailProblem says in plain words what an administrator can fix; anything else keeps the words of the email server.
func mailProblem(c *signIn, err error) error {
	var dns *net.DNSError
	var ne net.Error
	var answer *textproto.Error
	var cert *tls.CertificateVerificationError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &dns) && dns.IsNotFound:
		return fmt.Errorf("there is no email server named %s", c.SMTP.Host)
	case errors.As(err, &cert):
		return certificateProblem(c.SMTP.Host, cert, time.Now())
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Errorf("%s does not accept connections on port %d", c.SMTP.Host, c.SMTP.Port)
	case errors.As(err, &ne) && ne.Timeout():
		return fmt.Errorf("%s did not answer on port %d in time", c.SMTP.Host, c.SMTP.Port)
	case errors.As(err, &answer) && (answer.Code == 535 || answer.Code == 534):
		return errors.New("the email server refused the user name or the password")
	}
	return err
}

func sendMail(ctx context.Context, c *signIn, m message) error {
	return mailProblem(c, deliver(ctx, c, m))
}

func deliver(ctx context.Context, c *signIn, m message) error {
	if !c.mail() {
		return errors.New("no email server")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	addr := net.JoinHostPort(c.SMTP.Host, strconv.Itoa(c.SMTP.Port))
	conn, err := outsideDialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return err
	}
	defer conn.Close()
	end, _ := ctx.Deadline()
	conn.SetDeadline(end)
	conf := &tls.Config{ServerName: c.SMTP.Host, MinVersion: tls.VersionTLS12}
	secure := c.SMTP.Port == 465 && !c.SMTP.Plain
	if secure {
		conn = tls.Client(conn, conf)
	}
	cl, err := smtp.NewClient(conn, c.SMTP.Host)
	if err != nil {
		return err
	}
	defer cl.Close()
	if !secure && !c.SMTP.Plain {
		if ok, _ := cl.Extension("STARTTLS"); !ok {
			return errors.New("the email server does not offer encryption (STARTTLS)")
		}
		if err := cl.StartTLS(conf); err != nil {
			return err
		}
	}
	if c.SMTP.User != "" {
		_, methods := cl.Extension("AUTH")
		var auth smtp.Auth = loginAuth{c.SMTP.User, c.secrets.SMTP}
		if strings.Contains(methods, "PLAIN") && !c.SMTP.Plain {
			auth = smtp.PlainAuth("", c.SMTP.User, c.secrets.SMTP, c.SMTP.Host)
		}
		if err := cl.Auth(auth); err != nil {
			return err
		}
	}
	if err := cl.Mail(c.SenderEmail); err != nil {
		return err
	}
	if err := cl.Rcpt(m.to); err != nil {
		return err
	}
	w, err := cl.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(m.bytes(c)); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	cl.Quit()
	return nil
}

func (m message) bytes(c *signIn) []byte {
	var b bytes.Buffer
	mp := multipart.NewWriter(&b)
	from := mail.Address{Name: c.SenderName, Address: c.SenderEmail}
	_, domain, _ := strings.Cut(c.SenderEmail, "@")
	fmt.Fprintf(&b, "From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\nMessage-ID: <%s@%s>\r\nAuto-Submitted: auto-generated\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=%s\r\n\r\n",
		from.String(), (&mail.Address{Address: m.to}).String(), mime.QEncoding.Encode("utf-8", m.subject), time.Now().Format(time.RFC1123Z), newUUID(), domain, mp.Boundary())
	for _, x := range [][2]string{{"text/plain", m.text}, {"text/html", m.html}} {
		w, _ := mp.CreatePart(textproto.MIMEHeader{"Content-Type": {x[0] + "; charset=utf-8"}, "Content-Transfer-Encoding": {"quoted-printable"}})
		q := quotedprintable.NewWriter(w)
		q.Write([]byte(x[1]))
		q.Close()
	}
	mp.Close()
	return b.Bytes()
}

var mailTexts = map[string]struct{ subject, text, button string }{
	"signup":       {"Confirm your email address", "Confirm your address to finish signing up for {0}.", "Confirm email address"},
	"invite":       {"You are invited to {0}", "An account was opened for you at {0}. Accept the invitation to start.", "Accept the invitation"},
	"magiclink":    {"Sign in to {0}", "Use this link to sign in to {0}.", "Sign in"},
	"recovery":     {"Reset your password", "Someone asked to reset the password of your account at {0}.", "Choose a new password"},
	"email_change": {"Confirm your new email address", "Confirm this address to use it for your account at {0}.", "Confirm new address"},
}

const mailHTML = `<!doctype html><html lang="{lang}"><body style="margin:0;background:#f6f5f3;font:16px/1.6 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1917">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e7e5e4;border-radius:12px"><tr><td style="padding:28px">
<h1 style="margin:0 0 12px;font-size:20px;line-height:1.3">{subject}</h1><p style="margin:0 0 20px">{text}</p>{action}
<p style="margin:20px 0 0;color:#78716c;font-size:13px">{footer}</p></td></tr></table></td></tr></table></body></html>`

func (s *Server) buildMail(c *signIn, to, subject, text, button, link, code, footer string) message {
	name := c.SenderName
	if name == "" {
		name = s.project().Name
	}
	t := func(k string, a ...string) string { return translate(c.Language, k, a...) }
	subject, text, footer = t(subject, name), t(text, name), t(footer)
	m := message{to: to, subject: subject, text: text + "\r\n\r\n"}
	action := ""
	if link != "" {
		m.text += t(button) + ": " + link + "\r\n\r\n"
		action += `<p style="margin:0"><a href="` + html.EscapeString(link) + `" style="display:inline-block;background:#c2410c;color:#ffffff;text-decoration:none;font-weight:600;padding:11px 20px;border-radius:8px">` + html.EscapeString(t(button)) + `</a></p>`
	}
	if code != "" {
		line := t("Or enter this code:")
		m.text += line + " " + code + "\r\n\r\n"
		action += `<p style="margin:20px 0 0">` + html.EscapeString(line) + ` <strong style="font:600 20px ui-monospace,Menlo,Consolas,monospace;letter-spacing:3px">` + code + `</strong></p>`
	}
	m.text += footer + "\r\n"
	m.html = strings.NewReplacer("{lang}", c.Language, "{subject}", html.EscapeString(subject), "{text}", html.EscapeString(text), "{action}", action, "{footer}", html.EscapeString(footer)).Replace(mailHTML)
	return m
}

func (s *Server) testMail(c *signIn, to string) message {
	return s.buildMail(c, to, "Test email from {0}", "The email server of {0} works.", "", "", "", "You can ignore this email.")
}
