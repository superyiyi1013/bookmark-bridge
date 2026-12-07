import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: '.',
  entrypointsDir: 'entrypoints',
  manifest: {
    name: '收藏夹整理',
    version: '0.3.0',
    description: 'Give AI agents real-time read/write access to your bookmarks via MCP',
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwUZ6oHuD7vZ11vn/Y9ffVljxJtlg2E8vanHwabV4IyurLhi3tHmWXMUBGLSBG65wuP11ysgRkwfWqGng67gayn90RO6l9Ui6sZC897dVkiLZqNtZGUL0FIrRwc4TV8nv5dPNr2BlW5oV3Jcc0sLa+UssDxCSiJwrDKoReOvPU+fpB2fZb1w/n/HXRj96riy6zKRj5hUVTR3KhQgwS3SeAtbESyQMUt1V7VafAyYvdAQnqPbkLqZekc+ZdfpRpjgBj19TKH6oNlYpl5Z+CAw5PYrnV2nIlq691TGK9VETT93n1kCjSPQlMFRKd9C44qN8iPObdCtWrH4KZgIjrGu47wIDAQAB',
    permissions: ['bookmarks', 'nativeMessaging', 'offscreen', 'storage', 'sidePanel'],
    side_panel: {
      default_path: 'sidepanel.html',
    },
    icons: {
      '16': 'icon-16.png',
      '48': 'icon-48.png',
      '128': 'icon-128.png',
    },
  },
});
