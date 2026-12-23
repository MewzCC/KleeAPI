import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import './style.css'
import './klee-theme.css'
import './console.css'
import { initializeDecoration } from './modules/decoration'
import App from './App.vue'
import PortalView from './views/PortalView.vue'
import WorkspaceView from './views/WorkspaceView.vue'

// 仅限制控制台页面快捷操作，管理数据由后端鉴权保护。
window.addEventListener('keydown', event => {
  const key = event.key.toLowerCase()
  const inspect = ['i', 'j', 'c', 'k'].includes(key) &&
    ((event.ctrlKey && event.shiftKey) || (event.metaKey && event.altKey))
  if (key === 'f12' || inspect || (key === 'u' && (event.ctrlKey || event.metaKey))) {
    event.preventDefault()
    event.stopPropagation()
  }
}, true)
window.addEventListener('contextmenu', event => {
  if (!(event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')))
    event.preventDefault()
}, true)

const router = createRouter({ history: createWebHistory(), scrollBehavior(to, from, saved) { return saved || (to.path !== from.path ? { top: 0 } : false) }, routes: [
  { path: '/admin', component: PortalView },
  { path: '/admin/custom', component: () => import('./views/CustomWorkspaceView.vue') },
  { path: '/admin/codex', component: () => import('./views/CodexWorkspaceView.vue') },
  { path: '/admin/:platform(gateway|workbuddy|trae|qoder)', component: WorkspaceView },
  { path: '/:pathMatch(.*)*', redirect: '/admin' },
] })
router.beforeEach(to => {
  if(to.path==='/admin/gateway'&&to.query.tab==='codex'){
    const {tab,...query}=to.query
    return {path:'/admin/codex',query,hash:to.hash,replace:true}
  }
  return true
})
// 路由首次导航完成后再读取并清除 fragment，避免首次导航把密钥重新写回地址栏。
const app = createApp(App).use(router).use(ElementPlus)
initializeDecoration()
void router.isReady().then(() => app.mount('#app'))
