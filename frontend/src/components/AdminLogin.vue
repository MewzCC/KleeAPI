<script setup lang="ts">
import { ref } from "vue";
import { initialize } from "../modules/session";

const username = ref("");
const password = ref("");
const busy = ref(false);
const error = ref("");
async function login() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const response = await fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: username.value,
        password: password.value,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      error.value =
        response.status === 429
          ? "尝试次数过多，请稍后再试。"
          : response.status === 401
            ? "账号或密码错误，请重新输入。"
            : "登录失败，请检查本机服务。";
      return;
    }
    await initialize();
  } catch {
    error.value = "无法连接管理服务，请稍后重试。";
  } finally {
    busy.value = false;
    password.value = "";
  }
}
</script>

<template>
  <main class="login-shell">
    <form class="login-panel" @submit.prevent="login">
      <div class="login-brand"><span class="brand-mark">K</span>KleeAPI</div>
      <h1>登录管理控制台</h1>
      <label for="admin-user">管理员账号</label>
      <input
        id="admin-user"
        v-model="username"
        name="username"
        autocomplete="username"
        required
        autofocus
        maxlength="64"
      />
      <label for="admin-password">密码</label>
      <input
        id="admin-password"
        v-model="password"
        name="password"
        type="password"
        autocomplete="current-password"
        required
        maxlength="256"
      />
      <p v-if="error" role="alert">{{ error }}</p>
      <el-button type="primary" native-type="submit" :loading="busy"
        >登录</el-button
      >
    </form>
  </main>
</template>

<style scoped>
.login-shell {
  display: grid;
  place-items: center;
  min-height: 100dvh;
  padding: 84px 20px;
}
.login-panel {
  width: min(100%, 400px);
  min-width: 0;
  padding: clamp(24px, 5vw, 40px);
  border: 1px solid var(--border);
  background: var(--surface);
  border-radius: 20px;
  box-shadow: 0 16px 64px #0002;
}
.login-brand {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 18px;
  font-weight: 700;
}
h1 {
  font-size: 24px;
  margin: 30px 0 24px;
}
label {
  display: block;
  margin: 18px 0 8px;
  color: var(--muted);
  font-size: 14px;
}
input {
  width: 100%;
  height: 44px;
  padding: 0 12px;
  color: inherit;
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 16px;
}
input:focus {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
p {
  color: var(--el-color-danger);
  font-size: 14px;
}
.el-button {
  width: 100%;
  height: 44px;
  margin-top: 26px;
}
</style>
