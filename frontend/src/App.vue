<script setup lang="ts">
import { onMounted, onUnmounted } from "vue";
import { syncOnboardingCompletion } from "./modules/onboarding-sync";
import { initialize, session } from "./modules/session";
import KleeDecorations from "./components/KleeDecorations.vue";
import KleeStandee from "./components/KleeStandee.vue";
import ThemeToggle from "./components/ThemeToggle.vue";
import ScrollHint from "./components/ScrollHint.vue";
import { kleeTheme } from "./modules/decoration";
import AdminLogin from "./components/AdminLogin.vue";
onMounted(initialize);
let stopOnboardingSync: (() => void) | undefined;
onMounted(() => {
  stopOnboardingSync = syncOnboardingCompletion();
});
onUnmounted(() => stopOnboardingSync?.());
</script>
<template>
  <div v-if="session.error" class="boot">
    <h1>KleeAPI</h1>
    <el-alert :title="session.error" type="error" :closable="false" /><el-button
      @click="initialize"
      >重新连接</el-button
    >
  </div>
  <AdminLogin v-else-if="session.locked" />
  <div v-else-if="!session.ready" class="boot" role="status">
    正在连接本地工作空间…
  </div>
  <router-view v-else v-slot="{ Component, route }"
    ><KeepAlive include="WorkspaceView,CodexWorkspaceView" :max="5"
      ><component :is="Component" :key="route.path" /></KeepAlive
  ></router-view>
  <ThemeToggle
    v-if="!session.ready || session.error"
    class="boot-theme-toggle"
  />
  <KleeDecorations v-if="kleeTheme" />
  <KleeStandee v-if="kleeTheme" />
  <ScrollHint v-if="session.ready && !session.error" />
</template>

<style>
.theme-header-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 12px;
}
.boot-theme-toggle {
  position: fixed;
  top: 20px;
  right: 24px;
  z-index: 30;
}
@media (max-width: 600px) {
  .theme-header-actions {
    gap: 8px;
  }
  .portal-top .portal-local {
    display: none;
  }
  .workspace-top {
    flex-wrap: wrap;
    gap: 12px;
  }
}
</style>
