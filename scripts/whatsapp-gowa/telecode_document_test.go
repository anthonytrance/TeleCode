package usecase

import (
	"crypto/sha256"
	"encoding/hex"
	domainSend "github.com/aldinokemal/go-whatsapp-web-multidevice/domains/send"
	"github.com/spf13/viper"
	"os"
	"path/filepath"
	"testing"
)

func TestTelecodeDocumentConfiguredRoot(t *testing.T) {
	root := t.TempDir()
	t.Setenv("TELECODE_DOCUMENT_ROOT", "")
	previous := viper.Get("telecode_document_root")
	viper.Set("telecode_document_root", root)
	t.Cleanup(func() { viper.Set("telecode_document_root", previous) })
	target := filepath.Join(root, "configured.m4a")
	original := []byte("root loaded through GOWA configuration")
	if err := os.WriteFile(target, original, 0600); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(original)
	file, _, _, err := openTelecodeDocument(domainSend.FileRequest{LocalFile: &target, LocalSHA256: hex.EncodeToString(hash[:])})
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	spool, err := os.CreateTemp(telecodeDocumentRoot(), ".encrypted-test-*")
	if err != nil {
		t.Fatal(err)
	}
	spool.Close()
	if filepath.Dir(spool.Name()) != root {
		t.Fatal("encrypted spool escaped configured root")
	}
	if err := os.Remove(spool.Name()); err != nil {
		t.Fatal(err)
	}
}

func TestTelecodeDocumentScopeAndDigest(t *testing.T) {
	root := t.TempDir()
	t.Setenv("TELECODE_DOCUMENT_ROOT", root)
	target := filepath.Join(root, "original.mp4")
	bytes := []byte("original bytes, no conversion")
	if err := os.WriteFile(target, bytes, 0600); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(bytes)
	req := domainSend.FileRequest{LocalFile: &target, LocalSHA256: hex.EncodeToString(hash[:])}
	file, name, _, err := openTelecodeDocument(req)
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	if name != "original.mp4" {
		t.Fatal(name)
	}
	req.LocalSHA256 = hex.EncodeToString(make([]byte, 32))
	if file, _, _, err = openTelecodeDocument(req); err == nil {
		file.Close()
		t.Fatal("changed content was accepted")
	}
	outside := filepath.Join(t.TempDir(), "private.txt")
	if err := os.WriteFile(outside, bytes, 0600); err != nil {
		t.Fatal(err)
	}
	req.LocalFile = &outside
	if file, _, _, err = openTelecodeDocument(req); err == nil {
		file.Close()
		t.Fatal("outside file was accepted")
	}
}

// An optional real mounted-volume root exercises Windows paths which ordinary
// temporary-directory fixtures cannot reproduce. No account or network is used.
func TestTelecodeDocumentOriginalFiles(t *testing.T) {
	root := t.TempDir()
	if base := os.Getenv("TELECODE_DOCUMENT_TEST_ROOT"); base != "" {
		mounted, err := os.MkdirTemp(base, ".telecode-document-test-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := os.RemoveAll(mounted); err != nil {
				t.Error(err)
			}
		})
		root = mounted
	}
	t.Setenv("TELECODE_DOCUMENT_ROOT", root)
	for _, name := range []string{"voice.m4a", "photo.jpg", "movie.mp4", "report.pdf", "archive.zip", "café 音声.bin"} {
		t.Run(name, func(t *testing.T) {
			target := filepath.Join(root, name)
			original := []byte("exact original bytes for " + name)
			if err := os.WriteFile(target, original, 0600); err != nil {
				t.Fatal(err)
			}
			hash := sha256.Sum256(original)
			file, actualName, _, err := openTelecodeDocument(domainSend.FileRequest{LocalFile: &target, LocalSHA256: hex.EncodeToString(hash[:])})
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			if actualName != name {
				t.Fatalf("filename: got %q, want %q", actualName, name)
			}
			actual := make([]byte, len(original))
			if _, err := file.ReadAt(actual, 0); err != nil {
				t.Fatal(err)
			}
			if string(actual) != string(original) {
				t.Fatal("document bytes changed")
			}
		})
	}
}

func TestTelecodeDocumentAliasesAndEscape(t *testing.T) {
	root := t.TempDir()
	original := []byte("unchanged across directory aliases")
	target := filepath.Join(root, "voice.m4a")
	if err := os.WriteFile(target, original, 0600); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(original)
	t.Setenv("TELECODE_DOCUMENT_ROOT", root)
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	aliasedTarget := filepath.Join(alias, "voice.m4a")
	file, _, _, err := openTelecodeDocument(domainSend.FileRequest{LocalFile: &aliasedTarget, LocalSHA256: hex.EncodeToString(hash[:])})
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	// The configured root can use an alias while the attachment uses its target.
	t.Setenv("TELECODE_DOCUMENT_ROOT", alias)
	file, _, _, err = openTelecodeDocument(domainSend.FileRequest{LocalFile: &target, LocalSHA256: hex.EncodeToString(hash[:])})
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	outside := filepath.Join(t.TempDir(), "outside.m4a")
	if err := os.WriteFile(outside, original, 0600); err != nil {
		t.Fatal(err)
	}
	escape := filepath.Join(root, "escape.m4a")
	if err := os.Symlink(outside, escape); err != nil {
		t.Fatal(err)
	}
	file, _, _, err = openTelecodeDocument(domainSend.FileRequest{LocalFile: &escape, LocalSHA256: hex.EncodeToString(hash[:])})
	if err == nil {
		file.Close()
		t.Fatal("symlink outside private root was accepted")
	}
}
