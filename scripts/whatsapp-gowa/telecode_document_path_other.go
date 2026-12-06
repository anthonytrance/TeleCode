//go:build !windows

package usecase

import (
	"os"
	"path/filepath"
)

func telecodeDocumentPath(file *os.File) (string, error) {
	resolved, err := filepath.EvalSymlinks(file.Name())
	if err != nil {
		return "", err
	}
	return filepath.Abs(resolved)
}
