//go:build !linux

package app

func diskFree(string) int64 { return 0 }
