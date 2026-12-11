<template>
  <main class="login-page">
    <section class="gf-panel login-panel" aria-labelledby="login-title">
      <header class="login-header">
        <span class="login-mark"><i class="pi pi-bell"></i></span>
        <div>
          <h1 id="login-title" class="login-title">Alert overview</h1>
          <p class="login-subtitle">Sign in to see the alerts</p>
        </div>
      </header>

      <form v-if="hasPasswordLogin" class="login-form" @submit.prevent="submit">
        <label class="login-field">
          <span class="login-label">Username</span>
          <input
            ref="usernameInput"
            v-model="username"
            class="login-input"
            type="text"
            name="username"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            required
          />
        </label>

        <div class="login-field">
          <label class="login-label" for="login-password">Password</label>
          <div class="login-input-wrap">
            <input
              id="login-password"
              v-model="password"
              class="login-input login-input--has-action"
              :type="showPassword ? 'text' : 'password'"
              name="password"
              autocomplete="current-password"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              required
            />
            <button
              type="button"
              class="login-reveal"
              aria-label="Show password"
              :aria-pressed="showPassword"
              @mousedown.prevent
              @click="showPassword = !showPassword"
            >
              <i :class="showPassword ? 'pi pi-eye-slash' : 'pi pi-eye'" aria-hidden="true"></i>
            </button>
          </div>
        </div>

        <p v-if="errorMessage" class="login-error" role="alert">
          <i class="pi pi-exclamation-triangle"></i>
          {{ errorMessage }}
        </p>

        <button type="submit" class="login-submit" :disabled="submitting">
          <i v-if="submitting" class="pi pi-spin pi-spinner"></i>
          <span>{{ submitting ? 'Signing in…' : 'Sign in' }}</span>
        </button>
      </form>

      <template v-if="redirectProviders.length > 0">
        <div v-if="hasPasswordLogin" class="login-divider"><span>or</span></div>
        <a
          v-for="provider in redirectProviders"
          :key="provider.id"
          :href="provider.loginUrl"
          class="gf-btn login-provider"
        >
          <i class="pi pi-sign-in"></i>
          <span>{{ provider.label }}</span>
        </a>
      </template>
    </section>
  </main>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { auth, login } from '../auth'

const username = ref('')
const password = ref('')
const showPassword = ref(false)
const submitting = ref(false)
const errorMessage = ref<string | null>(null)
const usernameInput = ref<HTMLInputElement | null>(null)

const hasPasswordLogin = computed(() => auth.providers.some(p => p.type === 'password'))
const redirectProviders = computed(() => auth.providers.filter(p => p.type === 'redirect' && p.loginUrl))

const submit = async () => {
  if (submitting.value) return
  submitting.value = true
  errorMessage.value = null
  errorMessage.value = await login(username.value, password.value)
  submitting.value = false
  if (errorMessage.value) {
    // The password was cleared; don't leave the next attempt visible by default.
    password.value = ''
    showPassword.value = false
  }
}

onMounted(() => usernameInput.value?.focus())
</script>

<style scoped>
.login-page {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  padding: 1.5rem 1rem;
}

.login-panel {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
  width: 100%;
  max-width: 380px;
  padding: 2rem;
}

.login-header {
  display: flex;
  align-items: center;
  gap: 0.875rem;
}

.login-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--gf-radius);
  background: linear-gradient(135deg, #f05a28 0%, #fbca0a 100%);
  color: #111217;
  flex-shrink: 0;
}

.login-mark .pi {
  font-size: 18px;
  font-weight: 700;
}

.login-title {
  margin: 0;
  font-size: 20px;
  font-weight: 500;
  line-height: 1.3;
  color: var(--gf-text);
}

.login-subtitle {
  margin: 0;
  font-size: 13px;
  color: var(--gf-text-secondary);
}

.login-form {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.login-field {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}

.login-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--gf-text);
}

.login-input {
  height: 36px;
  padding: 0 0.625rem;
  font: inherit;
  font-size: 14px;
  color: var(--gf-text);
  background: var(--gf-canvas);
  border: 1px solid var(--gf-border-medium);
  border-radius: var(--gf-radius-sm);
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.login-input:hover {
  border-color: var(--gf-border-strong);
}

.login-input:focus {
  border-color: var(--gf-primary);
  box-shadow: 0 0 0 1px var(--gf-primary);
}

.login-input-wrap {
  position: relative;
  display: flex;
}

.login-input-wrap .login-input {
  flex: 1;
  min-width: 0;
}

.login-input--has-action {
  padding-right: 2.25rem;
}

/* Edge/Chromium add their own reveal button to password fields; we have ours */
.login-input::-ms-reveal {
  display: none;
}

.login-reveal {
  position: absolute;
  top: 0;
  right: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 100%;
  padding: 0;
  color: var(--gf-text-secondary);
  background: transparent;
  border: 0;
  border-radius: 0 var(--gf-radius-sm) var(--gf-radius-sm) 0;
  cursor: pointer;
  transition: color 0.15s;
}

.login-reveal:hover {
  color: var(--gf-text);
}

.login-reveal:focus-visible {
  outline: 2px solid var(--gf-primary);
  outline-offset: -2px;
}

.login-reveal .pi {
  font-size: 14px;
}

.login-error {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0;
  padding: 0.5rem 0.75rem;
  font-size: 13px;
  color: var(--gf-red);
  background: color-mix(in srgb, var(--gf-red) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--gf-red) 40%, transparent);
  border-radius: var(--gf-radius-sm);
}

.login-submit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  height: 36px;
  margin-top: 0.25rem;
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  color: #fff;
  background: var(--gf-primary);
  border: 1px solid transparent;
  border-radius: var(--gf-radius-sm);
  cursor: pointer;
  transition: filter 0.15s;
}

.login-submit:hover:not(:disabled) {
  filter: brightness(1.1);
}

.login-submit:disabled {
  opacity: 0.7;
  cursor: progress;
}

.login-submit:focus-visible {
  outline: 2px solid var(--gf-primary);
  outline-offset: 2px;
}

.login-divider {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  font-size: 12px;
  color: var(--gf-text-disabled);
}

.login-divider::before,
.login-divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--gf-border-weak);
}

.login-provider {
  height: 36px;
  text-decoration: none;
}
</style>
