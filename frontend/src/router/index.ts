import { createRouter, createWebHistory } from 'vue-router'

// 路由级代码分割：运营概览与模块工作台各自成块，
// 冷缓存打开概览时不会下载工作台、领域校验与导出相关脚本。
const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      name: 'overview',
      component: () => import('@/views/Overview.vue'),
    },
    {
      path: '/:moduleKey',
      name: 'module',
      component: () => import('@/views/WorkbenchView.vue'),
      props: true,
    },
  ],
})

export default router
