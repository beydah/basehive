package app

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

// s3Client speaks the small part of the S3 protocol that backups need (Signature Version 4, path-style addresses),
// so it works with AWS S3, Cloudflare R2, Backblaze B2, Wasabi, Hetzner, MinIO and others.
type s3Client struct {
	endpoint, region, bucket, key, secret string
}

type s3Object struct {
	Key          string
	Size         int64
	LastModified time.Time
}

const s3Part = 16 << 20 // also the memory one upload needs

var s3HTTP = &http.Client{Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 2 * time.Minute, IdleConnTimeout: 30 * time.Second, MaxIdleConnsPerHost: 2}}

func s3Escape(s string, slash bool) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.~", c) >= 0 || slash && c == '/' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func (c *s3Client) request(ctx context.Context, method, key string, q url.Values, body []byte) (*http.Request, error) {
	base, err := url.Parse(strings.TrimRight(c.endpoint, "/"))
	if err != nil {
		return nil, err
	}
	path := s3Escape(base.Path+"/"+c.bucket, true)
	if key != "" {
		path += "/" + s3Escape(key, true)
	}
	var l []string
	for _, k := range slices.Sorted(func(yield func(string) bool) {
		for k := range q {
			if !yield(k) {
				return
			}
		}
	}) {
		l = append(l, s3Escape(k, false)+"="+s3Escape(q.Get(k), false))
	}
	query := strings.Join(l, "&")
	r, err := http.NewRequestWithContext(ctx, method, base.Scheme+"://"+base.Host+path+"?"+query, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	stamp, day := now.Format("20060102T150405Z"), now.Format("20060102")
	sum := sha256.Sum256(body)
	hash := hex.EncodeToString(sum[:])
	r.Header.Set("X-Amz-Date", stamp)
	r.Header.Set("X-Amz-Content-Sha256", hash)
	canonical := method + "\n" + path + "\n" + query + "\nhost:" + base.Host + "\nx-amz-content-sha256:" + hash + "\nx-amz-date:" + stamp + "\n\nhost;x-amz-content-sha256;x-amz-date\n" + hash
	cs := sha256.Sum256([]byte(canonical))
	scope := day + "/" + c.region + "/s3/aws4_request"
	k := []byte("AWS4" + c.secret)
	for _, x := range []string{day, c.region, "s3", "aws4_request", "AWS4-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + hex.EncodeToString(cs[:])} {
		m := hmac.New(sha256.New, k)
		m.Write([]byte(x))
		k = m.Sum(nil)
	}
	r.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+c.key+"/"+scope+", SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature="+hex.EncodeToString(k))
	return r, nil
}

func (c *s3Client) do(ctx context.Context, method, key string, q url.Values, body []byte) (*http.Response, error) {
	for try := 0; ; try++ {
		r, err := c.request(ctx, method, key, q, body)
		if err != nil {
			return nil, err
		}
		res, err := s3HTTP.Do(r)
		if err == nil && res.StatusCode < 300 {
			return res, nil
		}
		if err == nil {
			b, _ := io.ReadAll(io.LimitReader(res.Body, 4<<10))
			res.Body.Close()
			var x struct{ Code, Message string }
			xml.Unmarshal(b, &x)
			err = fmt.Errorf("the storage answered %d %s %s", res.StatusCode, x.Code, clipText(x.Message, 200))
			if res.StatusCode < 500 && res.StatusCode != 429 {
				return nil, err
			}
		}
		if try == 3 || ctx.Err() != nil {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Second << try):
		}
	}
}

func (c *s3Client) call(ctx context.Context, method, key string, q url.Values, body []byte) ([]byte, http.Header, error) {
	res, err := c.do(ctx, method, key, q, body)
	if err != nil {
		return nil, nil, err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	return b, res.Header, err
}

// put uploads a stream of unknown length: small ones in one request, larger ones in parts.
func (c *s3Client) put(ctx context.Context, key string, src io.Reader) (size int64, err error) {
	buf := make([]byte, s3Part)
	n, err := io.ReadFull(src, buf)
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		_, _, err = c.call(ctx, "PUT", key, nil, buf[:n])
		return int64(n), err
	}
	if err != nil {
		return 0, err
	}
	b, _, err := c.call(ctx, "POST", key, url.Values{"uploads": {""}}, nil)
	if err != nil {
		return 0, err
	}
	var up struct{ UploadId string }
	if xml.Unmarshal(b, &up) != nil || up.UploadId == "" {
		return 0, errors.New("the storage did not start the upload")
	}
	defer func() {
		if err != nil {
			c.call(context.WithoutCancel(ctx), "DELETE", key, url.Values{"uploadId": {up.UploadId}}, nil)
		}
	}()
	done := "<CompleteMultipartUpload>"
	for part := 1; n > 0; part++ {
		_, h, err := c.call(ctx, "PUT", key, url.Values{"partNumber": {fmt.Sprint(part)}, "uploadId": {up.UploadId}}, buf[:n])
		if err != nil {
			return size, err
		}
		size += int64(n)
		done += fmt.Sprintf("<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>", part, h.Get("ETag"))
		if n, err = io.ReadFull(src, buf); err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return size, err
		}
	}
	b, _, err = c.call(ctx, "POST", key, url.Values{"uploadId": {up.UploadId}}, []byte(done+"</CompleteMultipartUpload>"))
	if err == nil && bytes.Contains(b, []byte("<Error>")) { // an error can hide behind status 200 here
		err = errors.New("the storage could not put the parts together")
	}
	return size, err
}

func (c *s3Client) list(ctx context.Context, prefix string) (out []s3Object, err error) {
	for next := ""; ; {
		q := url.Values{"list-type": {"2"}, "prefix": {prefix}, "max-keys": {"1000"}}
		if next != "" {
			q.Set("continuation-token", next)
		}
		b, _, err := c.call(ctx, "GET", "", q, nil)
		if err != nil {
			return nil, err
		}
		var x struct {
			Contents              []s3Object
			IsTruncated           bool
			NextContinuationToken string
		}
		if err := xml.Unmarshal(b, &x); err != nil {
			return nil, errors.New("the storage sent an unreadable list")
		}
		out = append(out, x.Contents...)
		if next = x.NextContinuationToken; !x.IsTruncated || next == "" || len(out) > 50000 {
			return out, nil
		}
	}
}
