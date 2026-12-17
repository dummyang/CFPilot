package server

// KV 直写兜底的语义复刻测试（对照 worker-core /preferred-ips）。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/deploy"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/scan"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/store"
)

type fakeKV struct {
	data   map[string]string
	puts   []string
	getErr error
}

func newFakeKV(seed map[string]string) *fakeKV {
	f := &fakeKV{data: map[string]string{}}
	for k, v := range seed {
		f.data[k] = v
	}
	return f
}

func (f *fakeKV) Get(_ context.Context, key string) (string, bool, error) {
	if f.getErr != nil {
		return "", false, f.getErr
	}
	v, ok := f.data[key]
	return v, ok, nil
}

func (f *fakeKV) Put(_ context.Context, key, value string) error {
	f.data[key] = value
	f.puts = append(f.puts, key)
	return nil
}

func (f *fakeKV) config(t *testing.T) map[string]any {
	t.Helper()
	var cfg map[string]any
	if err := json.Unmarshal([]byte(f.data[deploy.ConfigKey]), &cfg); err != nil {
		t.Fatalf("CONFIG 不是合法 JSON：%v (%q)", err, f.data[deploy.ConfigKey])
	}
	return cfg
}

func TestPushToKVReplaceClearsManualPool(t *testing.T) {
	kv := newFakeKV(map[string]string{
		deploy.LocalIpsKey: "192.0.2.1:443#old",
		deploy.ConfigKey:   `{"add":"198.51.100.9:443","addApi":"https://example.com/list","poolManual":false,"uuid":"keep-me","unknownField":42}`,
	})
	res := pushToKV(context.Background(), kv,
		[]string{"203.0.113.1:443#SJC", "203.0.113.2:443#HKG", "not a line!!"},
		"replace", scan.TargetLocal)
	if !res.OK || res.Via != "kv" {
		t.Fatalf("应 KV 直写成功，实际 %+v", res)
	}
	if res.Count != 2 || res.Invalid != 1 {
		t.Errorf("count/invalid 应为 2/1，实际 %d/%d", res.Count, res.Invalid)
	}
	if got := kv.data[deploy.LocalIpsKey]; got != "203.0.113.1:443#SJC\n203.0.113.2:443#HKG" {
		t.Errorf("优选池内容不对：%q", got)
	}
	cfg := kv.config(t)
	if cfg["add"] != "" {
		t.Errorf("replace 应清 config.add，实际 %v", cfg["add"])
	}
	if cfg["addApi"] != "https://example.com/list" {
		t.Errorf("addApi 不应被动，实际 %v", cfg["addApi"])
	}
	if cfg["poolManual"] != true {
		t.Errorf("应启用 poolManual，实际 %v", cfg["poolManual"])
	}
	if cfg["uuid"] != "keep-me" || cfg["unknownField"] != float64(42) {
		t.Errorf("其余配置字段应原样保留，实际 %v", cfg)
	}
}

func TestPushToKVAppendDedupes(t *testing.T) {
	kv := newFakeKV(map[string]string{
		deploy.LocalIpsKey: "203.0.113.1:443#old-remark\n[2001:db8::1]:443#v6",
		deploy.ConfigKey:   `{"add":"198.51.100.9:443","poolManual":true}`,
	})
	res := pushToKV(context.Background(), kv,
		[]string{"203.0.113.1:443#new-remark", "2001:db8::1:443", "203.0.113.3:8443"},
		"append", scan.TargetLocal)
	if !res.OK {
		t.Fatalf("应成功，实际 %+v", res)
	}
	// 203.0.113.1:443 已有（保留旧备注）；裸 IPv6 与 [IPv6]:443 同键去重；只新增 1 条
	if res.Added != 1 {
		t.Errorf("added 应为 1，实际 %d", res.Added)
	}
	got := kv.data[deploy.LocalIpsKey]
	if !strings.Contains(got, "#old-remark") || strings.Contains(got, "#new-remark") {
		t.Errorf("已有条目备注不应被覆盖：%q", got)
	}
	if !strings.HasSuffix(got, "203.0.113.3:8443") {
		t.Errorf("新条目应追加在尾部：%q", got)
	}
	if kv.config(t)["add"] != "198.51.100.9:443" {
		t.Error("append 不应清 config.add")
	}
}

func TestPushToKVAllInvalidWritesNothing(t *testing.T) {
	kv := newFakeKV(map[string]string{
		deploy.LocalIpsKey: "203.0.113.1:443",
		deploy.ConfigKey:   `{"add":"198.51.100.9:443"}`,
	})
	res := pushToKV(context.Background(), kv,
		[]string{"垃圾行", "also not valid!!"}, "replace", scan.TargetLocal)
	if res.OK {
		t.Fatalf("全无效行应失败，实际 %+v", res)
	}
	if len(kv.puts) != 0 {
		t.Errorf("全无效行绝不能写 KV（会被误当清空），实际写了 %v", kv.puts)
	}
	if kv.data[deploy.LocalIpsKey] != "203.0.113.1:443" {
		t.Error("原池子不应被动")
	}
}

func TestPushToKVRelay(t *testing.T) {
	kv := newFakeKV(map[string]string{
		deploy.ConfigKey: `{"relayPool":"192.0.2.10:443","uuid":"keep-me"}`,
	})
	res := pushToKV(context.Background(), kv,
		[]string{"192.0.2.10:443", "192.0.2.11:443"}, "append", scan.TargetRelay)
	if !res.OK || res.Added != 1 {
		t.Fatalf("relay append 应只新增 1，实际 %+v", res)
	}
	cfg := kv.config(t)
	if cfg["relayPool"] != "192.0.2.10:443\n192.0.2.11:443" || cfg["uuid"] != "keep-me" {
		t.Errorf("relayPool 合并或字段保留不对：%v", cfg)
	}

	res = pushToKV(context.Background(), kv,
		[]string{"192.0.2.20:443"}, "replace", scan.TargetRelay)
	if !res.OK || kv.config(t)["relayPool"] != "192.0.2.20:443" {
		t.Errorf("relay replace 应整体替换，实际 %+v / %v", res, kv.config(t)["relayPool"])
	}
}

func TestCleanCandidateLineParity(t *testing.T) {
	valid := []string{
		"203.0.113.1", "203.0.113.1:443#SJC_12_35.5", "[2001:db8::1]:443",
		"2001:db8::1", "example.com:8443#备注", "999.1.1.1:443", // 面板按域名宽容
	}
	for _, l := range valid {
		if !cleanCandidateLine(l) {
			t.Errorf("应可识别：%q", l)
		}
	}
	invalid := []string{"", "#只有备注", "203.0.113.1:0", "203.0.113.1:99999", "a b c", "[2001:db8::1", "http://example.com"}
	for _, l := range invalid {
		if cleanCandidateLine(l) {
			t.Errorf("应不可识别：%q", l)
		}
	}
}

// ---- pushPreferredIPs 通路选择 ----

// fakeCFKV 是只实现 KV values 读写的假 Cloudflare API。
func fakeCFKV(t *testing.T, kv *fakeKV) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(r.URL.Path, "/values/")
		if len(parts) != 2 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		key := parts[1]
		switch r.Method {
		case http.MethodGet:
			if v, ok := kv.data[key]; ok {
				_, _ = w.Write([]byte(v))
			} else {
				w.WriteHeader(http.StatusNotFound)
			}
		case http.MethodPut:
			raw, _ := io.ReadAll(r.Body)
			kv.data[key] = string(raw)
			kv.puts = append(kv.puts, key)
			_, _ = w.Write([]byte(`{"success":true}`))
		}
	}))
}

func testProfile() *store.Profile {
	return &store.Profile{
		CfToken: "test-token", AccountID: "acc-test", KVNamespaceID: "kv-test",
	}
}

// 面板 HTTP 明确拒绝（密码错 401）时绝不绕过改写 KV。
func TestPushPreferredIPsHTTPRejectionNoFallback(t *testing.T) {
	panel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"ok":false,"error":"密码错误"}`))
	}))
	defer panel.Close()

	kv := newFakeKV(map[string]string{deploy.ConfigKey: `{"poolManual":true}`})
	cf := fakeCFKV(t, kv)
	defer cf.Close()

	s := &Server{}
	s.SetCFAPIBase(cf.URL)
	res := s.pushPreferredIPs(context.Background(), testProfile(),
		panel.URL, "wrong-password",
		[]string{"203.0.113.1:443"}, "replace", scan.TargetLocal)
	if res.OK {
		t.Fatalf("面板 401 应失败，实际 %+v", res)
	}
	if len(kv.puts) != 0 {
		t.Errorf("HTTP 拒绝不得 KV 兜底，实际写了 %v", kv.puts)
	}
}

// 面板域名连不上（网络层失败）时改走 KV 直写。
func TestPushPreferredIPsNetworkFailureFallsBackToKV(t *testing.T) {
	// 先起后关，拿到一个必然连不上的地址（connection refused，网络层失败）。
	dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadHost := dead.URL
	dead.Close()

	kv := newFakeKV(map[string]string{
		deploy.ConfigKey: `{"add":"198.51.100.9:443","poolManual":false}`,
	})
	cf := fakeCFKV(t, kv)
	defer cf.Close()

	s := &Server{}
	s.SetCFAPIBase(cf.URL)
	res := s.pushPreferredIPs(context.Background(), testProfile(),
		deadHost, "panel-password",
		[]string{"203.0.113.1:443#SJC", "203.0.113.2:443#HKG"}, "replace", scan.TargetLocal)
	if !res.OK || res.Via != "kv" {
		t.Fatalf("网络失败应 KV 兜底成功，实际 %+v", res)
	}
	if res.PanelError == "" {
		t.Error("应保留面板原始错误供日志排查")
	}
	if got := kv.data[deploy.LocalIpsKey]; !strings.Contains(got, "203.0.113.1:443") {
		t.Errorf("优选池应已写入，实际 %q", got)
	}
	if fmt.Sprint(kv.config(t)["add"]) != "" {
		t.Error("replace 应清 config.add")
	}
}
