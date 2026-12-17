package server

// 优选结果回填：面板 API 优先，网络层失败时改走 Cloudflare API 直写 KV。
//
// ## 为什么需要兜底
//
// 控制面常是 *.pages.dev 生成域名，在部分网络下直连被阻断
// （TLS handshake timeout，上游 issue #45 同型）。小白无自定义域名时，
// 优选能选出 IP 却写不回面板，等于白跑。
//
// 桌面端持有 CF token + accountId + kvNamespaceId（令牌含
// workers_kv_storage:edit），可以直接写 KV，完全绕开面板域名。
// scanner CLI 独立运行、只持有面板域名 + scan token，没有这个条件，
// 所以作者原设计走面板 API；桌面端具备直写条件，补一条兜底通路。
//
// ## 策略：面板优先，KV 兜底（不是 KV 为主）
//
// 面板 /preferred-ips 是校验、合并、清手动池逻辑的权威实现，
// 且会失效 worker 的配置缓存。面板能通时走面板，语义零漂移；
// 只有**网络层失败**（取令牌或回填任一段连不上）才改走 KV 直写，
// 并在本地完整复刻面板语义（见 pushToKV）。
// HTTP 明确拒绝（401 密码错 / 400 无有效条目等）说明面板已答复，
// 绝不绕过改写 KV —— 否则等于用 CF 令牌绕过面板鉴权与校验。
//
// ## 残余风险
//
// KV 直写 CONFIG 是读-改-写：只动目标字段、其余原样保留，
// 但与用户同时在面板保存配置存在竞态（后写覆盖先写）。
// 面板路径靠 readFreshConfig 同样有此窗口，只是更小；
// 且 worker 配置缓存最长 15 秒，poolManual 等字段生效可能延迟，
// LOCAL_PREFERRED_IPS 本身每次订阅现读，写入即生效。

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/cfapi"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/deploy"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/scan"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/store"
)

// 与 worker-core api.ts 对齐的条数上限。
const (
	maxLocalIPsEntries  = 5000
	maxRelayPoolEntries = 200
)

// pushResult 是回填结果，Via 区分实际走的通路。
type pushResult struct {
	OK        bool
	Via       string // "panel" | "kv" | ""（失败）
	Count     int
	Added     int
	Invalid   int
	OverLimit int
	Proxy     string
	Error     string
	// PanelError 是面板通路的原始错误（走 KV 兜底时保留，供日志排查）。
	PanelError string
}

// pushPreferredIPs 回填优选结果：先面板，网络层失败且持有 CF 凭据时 KV 直写。
func (s *Server) pushPreferredIPs(ctx context.Context, profile *store.Profile, host, password string, lines []string, mode string, target scan.PushTarget) pushResult {
	tok := scan.FetchScannerToken(ctx, host, password, 25*time.Second)
	if tok.Proxy != "" {
		s.logf("面板登录经代理：" + tok.Proxy)
	}
	if !tok.OK {
		if tok.NetErr {
			if res, tried := s.pushViaKV(ctx, profile, lines, mode, target, tok.Error); tried {
				return res
			}
		}
		return pushResult{Error: tok.Error, PanelError: tok.Error}
	}

	res := scan.PostResultsTo(ctx, scan.DefaultCallbackURL(host), tok.Token, lines, mode, target, 20*time.Second)
	if res.Proxy != "" {
		s.logf("回填经代理：" + res.Proxy)
	}
	if res.OK {
		return pushResult{
			OK: true, Via: "panel", Count: res.Count, Added: res.Added,
			Invalid: res.Invalid, OverLimit: res.OverLimit, Proxy: res.Proxy,
		}
	}
	if res.NetErr {
		if kvRes, tried := s.pushViaKV(ctx, profile, lines, mode, target, res.Error); tried {
			return kvRes
		}
	}
	return pushResult{Error: res.Error, PanelError: res.Error, Proxy: res.Proxy}
}

// pushViaKV 在持有完整 CF 凭据时直写 KV。tried=false 表示没资格兜底，
// 调用方应保留面板原始错误。
func (s *Server) pushViaKV(ctx context.Context, profile *store.Profile, lines []string, mode string, target scan.PushTarget, panelErr string) (pushResult, bool) {
	if profile == nil || strings.TrimSpace(profile.CfToken) == "" ||
		strings.TrimSpace(profile.AccountID) == "" || strings.TrimSpace(profile.KVNamespaceID) == "" {
		return pushResult{}, false
	}
	s.logLevel("面板域名连不上，改走 Cloudflare API 直写 KV 回填（面板错误："+panelErr+"）", "warn")
	client := s.newCFClient(profile.CfToken)
	kv := cfKVStore{client: client, accountID: profile.AccountID, nsID: profile.KVNamespaceID}
	res := pushToKV(ctx, kv, lines, mode, target)
	res.PanelError = panelErr
	if !res.OK {
		res.Error = "面板回填失败（" + panelErr + "）；改走 Cloudflare 直写也失败：" + res.Error
	}
	return res, true
}

// kvStore 是 KV 直写需要的最小接口（测试用假实现）。
type kvStore interface {
	Get(ctx context.Context, key string) (string, bool, error) // bool=键存在
	Put(ctx context.Context, key, value string) error
}

type cfKVStore struct {
	client    *cfapi.Client
	accountID string
	nsID      string
}

func (k cfKVStore) Get(ctx context.Context, key string) (string, bool, error) {
	raw, state, err := k.client.GetKVValueState(ctx, k.accountID, k.nsID, key)
	if state == cfapi.KVError {
		return "", false, err
	}
	return raw, state == cfapi.KVFound, nil
}

func (k cfKVStore) Put(ctx context.Context, key, value string) error {
	return k.client.SetKVValue(ctx, k.accountID, k.nsID, key, value)
}

// pushToKV 完整复刻 worker-core /preferred-ips 的写入语义。
func pushToKV(ctx context.Context, kv kvStore, lines []string, mode string, target scan.PushTarget) pushResult {
	appendMode := mode == "append"
	rawLines := make([]string, 0, len(lines))
	for _, l := range lines {
		if t := strings.TrimSpace(l); t != "" {
			rawLines = append(rawLines, t)
		}
	}
	incoming, invalid := splitValidCandidateLines(rawLines)
	if len(incoming) == 0 && len(rawLines) > 0 {
		// 全是看不懂的行：不动池子（与面板一致，绝不当成「清空」）。
		return pushResult{Invalid: invalid, Error: fmt.Sprintf("没有可识别的条目（已跳过 %d 行）", invalid)}
	}

	if target == scan.TargetRelay {
		return pushRelayToKV(ctx, kv, incoming, invalid, appendMode)
	}
	return pushLocalToKV(ctx, kv, incoming, invalid, appendMode)
}

func pushLocalToKV(ctx context.Context, kv kvStore, incoming []string, invalid int, appendMode bool) pushResult {
	previous, _, err := kv.Get(ctx, deploy.LocalIpsKey)
	if err != nil {
		return pushResult{Invalid: invalid, Error: "读取优选池失败：" + err.Error()}
	}
	added := len(incoming)
	var cleaned string
	if appendMode {
		existing := nonEmptyLines(previous)
		seen := map[string]bool{}
		for _, l := range existing {
			seen[candidateKey(l)] = true
		}
		fresh := make([]string, 0, len(incoming))
		for _, l := range incoming {
			k := candidateKey(l)
			if seen[k] {
				continue
			}
			seen[k] = true
			fresh = append(fresh, l)
		}
		added = len(fresh)
		cleaned = strings.Join(append(existing, fresh...), "\n")
	} else {
		cleaned = strings.Join(incoming, "\n")
	}
	overLimit := 0
	if ls := nonEmptyLines(cleaned); len(ls) > maxLocalIPsEntries {
		overLimit = len(ls) - maxLocalIPsEntries
		cleaned = strings.Join(ls[:maxLocalIPsEntries], "\n")
	}
	// 同值不重复写，省 KV 写配额（与面板一致）。
	if previous != cleaned {
		if err := kv.Put(ctx, deploy.LocalIpsKey, cleaned); err != nil {
			return pushResult{Invalid: invalid, Error: "写入优选池失败：" + err.Error()}
		}
	}

	// CONFIG 补丁：replace 清手动池 config.add（不动 addApi/addCsv）；
	// 两种模式都启用 poolManual，否则回填的 IP 不进订阅。
	cfg, err := readConfigMap(ctx, kv)
	if err != nil {
		return pushResult{Invalid: invalid, Error: err.Error()}
	}
	changed := false
	if !appendMode {
		if add, _ := cfg["add"].(string); strings.TrimSpace(add) != "" {
			cfg["add"] = ""
			changed = true
		}
	}
	if pm, _ := cfg["poolManual"].(bool); !pm {
		// 缺失时面板也会 patch poolManual=true 后保存（fresh.poolManual 为
		// undefined 时 !fresh.poolManual 成立），这里同口径显式写 true。
		cfg["poolManual"] = true
		changed = true
	}
	if changed {
		if err := writeConfigMap(ctx, kv, cfg); err != nil {
			return pushResult{Invalid: invalid, Error: err.Error()}
		}
	}
	return pushResult{
		OK: true, Via: "kv", Count: len(incoming), Added: added,
		Invalid: invalid, OverLimit: overLimit,
	}
}

func pushRelayToKV(ctx context.Context, kv kvStore, incoming []string, invalid int, appendMode bool) pushResult {
	if len(incoming) == 0 {
		return pushResult{Invalid: invalid, Error: "没有可识别的反代入口"}
	}
	accepted := incoming
	if len(accepted) > maxRelayPoolEntries {
		accepted = accepted[:maxRelayPoolEntries]
	}
	overLimit := len(incoming) - len(accepted)

	cfg, err := readConfigMap(ctx, kv)
	if err != nil {
		return pushResult{Invalid: invalid, Error: err.Error()}
	}
	currentText, _ := cfg["relayPool"].(string)
	current := nonEmptyLines(currentText)

	added := len(accepted)
	var merged []string
	if appendMode {
		seen := map[string]bool{}
		for _, l := range current {
			seen[candidateKey(l)] = true
		}
		fresh := make([]string, 0, len(accepted))
		for _, l := range accepted {
			k := candidateKey(l)
			if seen[k] {
				continue
			}
			seen[k] = true
			fresh = append(fresh, l)
		}
		added = len(fresh)
		merged = append(append([]string{}, current...), fresh...)
	} else {
		merged = accepted
	}
	if len(merged) > maxRelayPoolEntries {
		merged = merged[:maxRelayPoolEntries]
	}
	cfg["relayPool"] = strings.Join(merged, "\n")
	if err := writeConfigMap(ctx, kv, cfg); err != nil {
		return pushResult{Invalid: invalid, Error: err.Error()}
	}
	return pushResult{
		OK: true, Via: "kv", Count: len(accepted), Added: added,
		Invalid: invalid, OverLimit: overLimit,
	}
}

// readConfigMap 读 CONFIG 原始 JSON 为 map，只动目标字段、其余原样保留
// （含本版本不认识的字段）。键不存在按空配置处理；读失败/非法 JSON 报错，
// 绝不拿空配置覆盖写回。
func readConfigMap(ctx context.Context, kv kvStore) (map[string]any, error) {
	raw, found, err := kv.Get(ctx, deploy.ConfigKey)
	if err != nil {
		return nil, fmt.Errorf("读取配置失败：%w", err)
	}
	if !found || strings.TrimSpace(raw) == "" {
		return map[string]any{}, nil
	}
	var cfg map[string]any
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil || cfg == nil {
		return nil, fmt.Errorf("配置格式损坏，未写入")
	}
	return cfg, nil
}

func writeConfigMap(ctx context.Context, kv kvStore, cfg map[string]any) error {
	raw, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	if err := kv.Put(ctx, deploy.ConfigKey, string(raw)); err != nil {
		return fmt.Errorf("写入配置失败：%w", err)
	}
	return nil
}

func nonEmptyLines(text string) []string {
	var out []string
	for _, l := range strings.Split(text, "\n") {
		if t := strings.TrimSpace(l); t != "" {
			out = append(out, t)
		}
	}
	return out
}

// candidateKey 与面板 keyOf 一致：去备注、[IPv6]:port 归一为 IPv6:port。
var bracketPortRe = regexp.MustCompile(`^\[([^\]]+)\]:(\d+)$`)

func candidateKey(line string) string {
	head := strings.TrimSpace(strings.SplitN(line, "#", 2)[0])
	return bracketPortRe.ReplaceAllString(head, "$1:$2")
}

// splitValidCandidateLines 复刻 worker-core sub-engine 的同名清洗器。
func splitValidCandidateLines(lines []string) (valid []string, invalid int) {
	for _, l := range lines {
		if cleanCandidateLine(l) {
			valid = append(valid, l)
		} else {
			invalid++
		}
	}
	return valid, invalid
}

// cleanCandidateLine 复刻 cleanIpLine 的可识别判定（只判有效性，不取字段）。
func cleanCandidateLine(line string) bool {
	text := strings.TrimSpace(line)
	text = strings.Trim(text, `"'`)
	text = strings.TrimSpace(text)
	if text == "" || strings.HasPrefix(text, "#") {
		return false
	}
	if i := strings.Index(text, "#"); i >= 0 {
		text = strings.TrimSpace(text[:i])
	}
	if text == "" {
		return false
	}
	if strings.HasPrefix(text, "[") {
		close := strings.Index(text, "]")
		if close < 0 {
			return false
		}
		host, rest := text[1:close], text[close+1:]
		if rest != "" {
			if !strings.HasPrefix(rest, ":") || !isPortText(rest[1:]) {
				return false
			}
		}
		return isIPv6Text(host) || isIPv4Text(host)
	}
	switch strings.Count(text, ":") {
	case 0:
		return isIPv4Text(text) || isIPv6Text(text) || isHostnameText(text)
	case 1:
		host, port, _ := strings.Cut(text, ":")
		if !isPortText(port) {
			return false
		}
		return isIPv4Text(host) || isIPv6Text(host) || isHostnameText(host)
	default: // 裸 IPv6
		return isIPv6Text(text)
	}
}

func isPortText(s string) bool {
	if len(s) == 0 || len(s) > 5 {
		return false
	}
	n, err := strconv.Atoi(s)
	return err == nil && n > 0 && n <= 65535
}

func isIPv4Text(s string) bool {
	parts := strings.Split(s, ".")
	if len(parts) != 4 {
		return false
	}
	for _, p := range parts {
		if p == "" || len(p) > 3 {
			return false
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 255 || strconv.Itoa(n) != p {
			// 面板正则允许前导零（Number 解析），这里放宽：只查数字与范围
			if err != nil || n < 0 || n > 255 {
				return false
			}
			for _, c := range p {
				if c < '0' || c > '9' {
					return false
				}
			}
		}
	}
	return true
}

func isIPv6Text(s string) bool {
	if !strings.Contains(s, ":") {
		return false
	}
	for _, c := range s {
		ok := c == ':' || c == '.' || (c >= '0' && c <= '9') ||
			(c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !ok {
			return false
		}
	}
	ip := net.ParseIP(s)
	return ip != nil && strings.Contains(s, ":")
}

var hostnameRe = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$`)

func isHostnameText(s string) bool { return hostnameRe.MatchString(s) }
