package module

import (
	"testing"

	"opscore/internal/central"
)

// 新环境(空 central store)下所有插件默认启用：否则 /api/manifest 会把 containers 过滤掉，
// 容器管理/K8s 证书页在控制台“消失”。
func TestInitPluginStoreDefaultsAllPluginsActive(t *testing.T) {
	s, err := central.NewSQLite(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	InitPluginStore(s)
	for _, m := range coreModules {
		if m.Group == "plugin" && !IsPluginActive(m.ID) {
			t.Fatalf("plugin %s 未默认启用(空 store)", m.ID)
		}
	}

	// 显式停用的插件, 重启后再 Init 也不能被默认值覆盖
	SetPluginActive("containers", false)
	InitPluginStore(s)
	if IsPluginActive("containers") {
		t.Fatal("显式停用的 containers 被默认值覆盖")
	}
}
