<template>
  <App v-if="auth.status === 'authenticated'" />
  <LoginView v-else-if="auth.status === 'unauthenticated'" />
  <div v-else class="auth-splash" role="status">
    <i class="pi pi-spin pi-spinner"></i>
    <p v-if="auth.status === 'unreachable'">Server not reachable, retrying…</p>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, watch } from 'vue'
import App from './App.vue'
import LoginView from './components/LoginView.vue'
import { auth, refreshSession } from './auth'

// Renews the sliding session (and notices an expired/revoked one) while the
// dashboard runs unattended. Well below the session lifetime on purpose.
const SESSION_REFRESH_MS = 60 * 60 * 1000
const RETRY_MS = 5000

let refreshTimer: ReturnType<typeof setInterval> | undefined
let retryTimer: ReturnType<typeof setTimeout> | undefined

// Until App.vue takes over theming, follow the saved theme (or the system
// preference) so the login screen doesn't flash in the wrong colours.
const applyStoredTheme = () => {
  let theme = 'dark'
  const match = document.cookie.match(/(?:^|;\s*)alertsSettings=([^;]*)/)
  try {
    if (match) theme = JSON.parse(decodeURIComponent(match[1])).theme ?? theme
  } catch {
    // ignore malformed cookie, keep default
  }
  const dark = theme === 'system'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : theme === 'dark'
  document.documentElement.classList.toggle('dark', dark)
}

watch(
  () => auth.status,
  (status) => {
    clearTimeout(retryTimer)
    if (status === 'unreachable') {
      retryTimer = setTimeout(() => {
        auth.status = 'loading'
        refreshSession()
      }, RETRY_MS)
    }
  }
)

onMounted(() => {
  applyStoredTheme()
  refreshSession()
  refreshTimer = setInterval(refreshSession, SESSION_REFRESH_MS)
})

onUnmounted(() => {
  clearInterval(refreshTimer)
  clearTimeout(retryTimer)
})
</script>

<style scoped>
.auth-splash {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  min-height: 100vh;
  color: var(--gf-text-secondary);
}

.auth-splash .pi {
  font-size: 1.5rem;
}
</style>
