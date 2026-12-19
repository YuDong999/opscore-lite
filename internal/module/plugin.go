package module

import (
	"log"
	"opscore/internal/central"
	"sync"
)

var (
	cs       central.CentralStore
	activeMap   = map[string]bool{}
	activeMu    sync.RWMutex
)

func InitPluginStore(c central.CentralStore) {
	cs = c
	states, err := c.GetAllModuleStates()
	if err != nil {
		log.Printf("[module] load states: %v", err)
		states = map[string]bool{}
	}
	activeMu.Lock()
	activeMap = states
	if activeMap == nil {
		activeMap = map[string]bool{}
	}
	// 未显式停用过的插件一律默认启用：与 PluginList 的展示语义(未配置=启用)保持一致。
	// 旧实现在这里只硬编码了 dbmanager / logmonitor, 新环境(central store 为空)下
	// containers 等插件不在 activeMap → /api/manifest 把它们过滤掉 → 整个容器管理(含
	// K8s 证书页)在控制台“消失”。显式存了 false 的插件仍保持停用。
	for _, m := range coreModules {
		if m.Group == "plugin" {
			if _, ok := activeMap[m.ID]; !ok {
				activeMap[m.ID] = true
			}
		}
	}
	activeMu.Unlock()
}

func IsPluginActive(id string) bool {
	activeMu.RLock()
	defer activeMu.RUnlock()
	return activeMap[id]
}

func SetPluginActive(id string, active bool) {
	activeMu.Lock()
	activeMap[id] = active
	activeMu.Unlock()
	if cs != nil {
		if err := cs.SetModuleState(id, active); err != nil {
			log.Printf("[module] persist state: %v", err)
		}
	}
}

func AllPluginStates() map[string]bool {
	activeMu.RLock()
	defer activeMu.RUnlock()
	ret := make(map[string]bool, len(activeMap))
	for k, v := range activeMap {
		ret[k] = v
	}
	return ret
}
