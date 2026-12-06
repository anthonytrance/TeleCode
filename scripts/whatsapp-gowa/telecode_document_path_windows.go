package usecase

import (
	"fmt"
	"os"
	"runtime"

	"golang.org/x/sys/windows"
)

// Resolve the already-opened object instead of walking reparse-point metadata.
// EvalSymlinks can fail on mounted volumes even when Windows opens the path.
// Volume GUID names also make different drive/mount aliases compare equally.
func telecodeDocumentPath(file *os.File) (string, error) {
	defer runtime.KeepAlive(file)
	var lastErr error
	for _, flags := range []uint32{1, 0} { // VOLUME_NAME_GUID, then DOS/UNC names.
		buffer := make([]uint16, 256)
		for {
			n, err := windows.GetFinalPathNameByHandle(windows.Handle(file.Fd()), &buffer[0], uint32(len(buffer)), flags)
			if err != nil {
				lastErr = err
				break
			}
			if n == 0 || n > 32768 {
				return "", fmt.Errorf("invalid final document path length")
			}
			if n < uint32(len(buffer)) {
				return windows.UTF16ToString(buffer[:n]), nil
			}
			buffer = make([]uint16, n+1)
		}
	}
	return "", fmt.Errorf("resolve opened document path: %w", lastErr)
}
