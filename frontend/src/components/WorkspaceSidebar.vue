<script setup lang="ts">
import {computed} from 'vue'
import ConsoleIcon from './ConsoleIcon.vue'
import {baseURL,codexBaseURL,names,platformLink,portalLink,workspacePlatforms} from '../modules/session'
import {sidebarCollapsed,toggleSidebar} from '../modules/sidebar'
import type {AccountPlatform} from '../types'
const props=defineProps<{platform:AccountPlatform;tab:string;tabs:{id:string;label:string}[];accountCount?:number}>()
const emit=defineEmits<{'update:tab':[value:string]}>()
const address=computed(()=>props.platform==='codex'?codexBaseURL():baseURL(props.platform==='custom'?'gateway':props.platform))
</script>
<template>
  <aside class="sidebar">
    <div class="sidebar-heading"><RouterLink class="brand" :to="portalLink()" aria-label="KleeAPI 首页"><span class="brand-mark">K</span><span class="sidebar-text">KleeAPI<small>LOCAL CONSOLE</small></span></RouterLink><button class="sidebar-toggle" type="button" :aria-label="sidebarCollapsed ? '展开导航栏' : '折叠导航栏'" :title="sidebarCollapsed ? '展开导航栏' : '折叠导航栏'" :aria-expanded="!sidebarCollapsed" aria-controls="sidebar-navigation" @click="toggleSidebar"><ConsoleIcon :name="sidebarCollapsed ? 'expand' : 'collapse'" :size="18" /></button></div>
    <div class="platform-switcher"><p class="nav-label">切换平台</p><RouterLink v-for="item in workspacePlatforms" :key="item" :to="platformLink(item)" :class="{current:item===platform}" :aria-label="names[item]" :title="names[item]" :aria-current="item===platform?'page':undefined"><span class="platform-dot" :class="item" /><span class="platform-short" aria-hidden="true">{{ item==='gateway'?'K':names[item].slice(0,1) }}</span><span class="sidebar-text">{{ names[item] }}</span><span v-if="item===platform" class="switch-current">当前</span></RouterLink></div>
    <p class="nav-label">{{ names[platform] }}</p><nav id="sidebar-navigation" aria-label="工作空间导航"><button v-for="item in tabs" :key="item.id" :class="{active:tab===item.id}" :aria-label="item.label" :title="item.label" :aria-current="tab===item.id?'page':undefined" @click="emit('update:tab',item.id)"><ConsoleIcon :name="item.id" :size="18" /><span class="sidebar-text">{{ item.label }}</span><span v-if="item.id==='accounts'&&accountCount" class="nav-count sidebar-text">{{ accountCount }}</span></button></nav>
    <div class="sidebar-bottom"><RouterLink class="sidebar-home" :to="portalLink()" aria-label="所有平台" title="所有平台"><ConsoleIcon name="back" :size="16" /><span class="sidebar-text">所有平台</span></RouterLink><span class="local-label"><i /> 本地工作空间</span><code>{{ address }}</code></div>
  </aside>
</template>
