import { packager } from '@electron/packager'
await packager({
  electronZipDir: process.env.ELECTRON_ZIP_DIR,
  dir: '.', name: 'TakePick', executableName: '拾片', out: 'dist', overwrite: true,
  appBundleId: 'local.takepick.desktop',
  icon: process.platform === 'darwin' ? 'assets/TakePick.icns' : undefined,
  asar: { unpack: '**/node_modules/@ffmpeg-installer/**/*' },
  ignore: [/^\/(test|dist|scripts|assets)(\/|$)/]
})
