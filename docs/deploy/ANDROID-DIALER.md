# LawLink 安卓外呼终端部署

## 1. 范围

安卓应用 `cn.hlhlawyer.lawlink.dialer` 是 LawLink 电脑端外呼控制台的
受控拨号终端。它不提供第二套独立 CRM，也不保存完整的客户名单。

应用只用于公司内部安卓手机，通过公司签名 APK 分发，不进入 Google Play。

## 2. GitHub 方案核对

2026-12-06 在 GitHub 检索 Capacitor Android 前台服务、通话和连续外呼项目。
未发现可直接用于本系统的成熟通话插件；现有项目规模和维护活跃度不足以承担
客户隐私、企业级锁与禁呼状态机。

因此采用以下组合：

- 官方 [ionic-team/capacitor](https://github.com/ionic-team/capacitor) 壳层。
- LawLink 自有 Kotlin 前台服务与 Capacitor 插件。
- LawLink 自有 HTTPS 配对、心跳、指令与结果接口。

不复制不明来源的通话或通讯录代码，不新增通讯录、短信读取能力。

## 3. 权限

应用只声明以下权限：

| 权限 | 用途 |
|---|---|
| `CALL_PHONE` | 经销售确认后调用系统拨号器发起外呼 |
| `READ_PHONE_STATE` | 识别通话状态，避免重复拨号 |
| `READ_CALL_LOG` | 通话结束后只匹配本次外呼对应的一条记录 |
| `POST_NOTIFICATIONS` | 显示前台服务和当前外呼状态 |
| `SYSTEM_ALERT_WINDOW` | Android 10 及以上允许用户主动开启后台拨号 |
| `FOREGROUND_SERVICE` | 保持受控外呼服务运行 |
| `FOREGROUND_SERVICE_SPECIAL_USE` | 声明用户主动启动的受控外呼前台服务 |
| `INTERNET` | 与 LawLink HTTPS 服务通信 |

严禁加入 `READ_CONTACTS`、`READ_SMS`、`RECEIVE_SMS` 或 `SEND_SMS`。
如厂商系统要求额外的后台运行授权，应由管理员在受管手机上手工开启，
不得通过申请更宽的隐私权限绕过。

### Android 10 及以上的后台拨号

Android 10 起限制后台应用直接拉起拨号界面，前台服务本身也不自动获得这项
豁免。销售首次启用时，须在 LawLink 外呼 App 内点击“开启后台拨号权限”，
再在系统设置中允许“显示在其他应用上层”。该权限只用于用户已从电脑端发起
的受控 `ACTION_CALL`，不绘制悬浮内容。

未开启时，App 会拒绝启动外呼服务，不会静默失败或重复拨号。厂商系统若仍有
额外的后台界面启动限制，须在受管手机上单独加入白名单，并完成真机矩阵验收。

若服务因权限撤销或进程终止而停止超过 2 分钟，下次设备心跳会把遗留的活动指令
收敛为失败结果，并将会话暂停为 `DEVICE_OFFLINE`，避免电脑端永久卡在“外呼中”。
仍在运行的手机心跳会携带当前活动指令 ID；只是网络中断后恢复时不会被当成
设备丢失，系统会继续等待真实 CallLog，不会把进行中的长通话误判为失败。

### Android 14 及以上的设备授权

LawLink **不申请默认电话应用角色**。该角色会接管手机拨号盘、来电与系统通话
界面，不适合律所 CRM，也不应成为部署前提。

前台服务采用 Android 的 `specialUse` 类型，子类型明确为“用户从 LawLink CRM
启动的受控外呼”，因此不依赖 `MANAGE_OWN_CALLS` 或默认电话应用角色。

应用设置 `android:allowBackup="false"`。设备绑定令牌由 Android Keystore
保护的 EncryptedSharedPreferences 保存，Keystore 主密钥无法跨设备或备份
恢复，因此禁止系统备份，避免恢复出无法解密的凭证。Android 12 及以上另有
`dataExtractionRules`，在设备间迁移时同样排除全部 SharedPreferences。

`READ_CALL_LOG` 在 Android 上是 hard-restricted 权限。部署分为两种模式：

1. **基础外呼模式**：只授予电话和通知权限。自动拨号、手动暂停、通话结束回调
   和电脑端结果处理可用；系统无法可靠区分振铃与真正接通，因此不自动触发
   60 秒微信暂停，技术结果保守回写 `UNKNOWN`。
2. **精确结果模式**：由公司 MDM / Device Owner 或受控安装器把应用加入
   `READ_CALL_LOG` 白名单。手机随后授予通话记录权限，系统才能读取仅与本次
   拨号匹配的一条 CallLog，并精确判定未接、短通话和接通。只有 CallLog
   最终确认 `CONNECTED` 且真实通话达到 60 秒时，会话才自动暂停。

不采用 ADB 长期绕过或 Google Play 政策豁免作为正式部署方案。精确结果模式
必须由管理员在受管设备上完成；基础模式不会申请通讯录、短信或历史通话内容。

### 60 秒确认边界

Android 系统电话状态无法可靠区分“拨号/振铃”与“真正接通”。因此一期不会仅凭
非空闲状态自动把会话改为 `PAUSED_WECHAT`：

- 通话墙钟达到 60 秒时，电脑端只显示“请确认已与客户通话”的人工确认条。
- 销售明确点击“已加微信”等结果后，才执行对应停呼与暂停动作。
- 未操作时，最终结果仍以 CallLog 为准；`UNKNOWN`、`NO_ANSWER`、`FAILED`
  或长振铃都不会自动产生微信暂停。
- 精确模式在通话结束并确认 `CONNECTED`、真实时长达到 60 秒后再自动暂停，
  为接通结果保留可靠证据。

## 4. 开发环境

- Node.js 20 以上。
- JDK 21（Capacitor 7 的 Android 库按 Java 21 编译）。
- Android SDK Platform 35 和对应 Build Tools。
- 设置 `ANDROID_HOME` 或 `ANDROID_SDK_ROOT` 指向 Android SDK。
- 将 `adb`、`sdkmanager` 和 Gradle 包装器所在环境加入 `PATH`。

当前项目已在 JDK 21、Android SDK Platform 35、Build Tools 35.0.0 和
Android 命令行工具上完成 Kotlin 单元测试。新构建机仍须先安装这些依赖。

当前仓库位于含中文的 Windows 路径。`android/gradle.properties` 已按 Android
Gradle Plugin 的要求显式启用 `android.overridePathCheck=true`。如果换到其他
构建机，建议优先使用纯 ASCII 路径；该覆盖参数只解决路径检查，不改变 Android
对文件名和资源路径的限制。Gradle 测试进程在含中文的构建输出路径上可能无法
装载已编译测试类，因此本机验证统一把构建目录放到纯 ASCII 位置：

```powershell
$env:LAWLINK_ANDROID_BUILD_ROOT = "D:\LawLinkAndroidBuild"
```

该变量只改变 Gradle 输出目录，不改源码目录；不设置时仍使用 `android/*/build`。

## 5. 同步与构建

```powershell
npm install
npx cap sync android
$env:JAVA_HOME = "C:\path\to\jdk-21"
$env:ANDROID_HOME = "C:\path\to\android-sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:LAWLINK_ANDROID_BUILD_ROOT = "D:\LawLinkAndroidBuild"
cd android
.\gradlew.bat testDebugUnitTest
.\gradlew.bat assembleDebug
```

调试 APK 输出：

```text
D:\LawLinkAndroidBuild\app\outputs\apk\debug\app-debug.apk
```

正式内部分发必须使用公司固定签名，不能把分发版本与调试签名混用。

## 6. 签名与内部分发

1. 在受控管理员电脑生成公司外呼应用专用 keystore，并保存在仓库外。
2. 签名口令只保存在当前 Windows 用户的 DPAPI 凭据记录；不得创建或保存
   `android/keystore.properties`、明文口令文件或明文凭据备份。
3. `android/app/build.gradle` 只从子进程环境读取
   `KEYSTORE_PATH`、`STORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD`。
   `gradle.taskGraph.whenReady` 对解析后的任务图检查；任一实际配置 release
   signing/package/assemble/bundle/build 的任务缺变量时必须失败，`aR`
   缩写也不能绕过。
4. `scripts/build-dialer-release.ps1` 负责解密 DPAPI 凭据，仅把四个签名变量
   注入单独的 `assembleRelease` Gradle 子进程。`clean/testDebugUnitTest`
   先在无签名变量的独立子进程执行，并处理 JDK 21、Android SDK 与非 ASCII
   路径。Wrapper 在本地固定卷创建唯一 ASCII NTFS junction，校验映射的
   `settings.gradle`、`gradlew.bat`、`variables.gradle`，在 `android/build`
   写删探针并执行 `gradlew help`。Gradle 子进程的 `TEMP`/`TMP` 同时指向
   短 ASCII 本地临时根，避免 JDK loopback socket 路径失败。所有 Gradle
   使用 `--console=plain`。
5. keystore 另做 AES-256/HMAC 可携加密备份；随机恢复口令同时保存在 DPAPI
   CurrentUser 文件和 Windows Credential Manager。备份必须能解密并通过
   keystore hash 与证书指纹校验。
6. 每次升级保持同一 `applicationId` 和同一签名证书；证书 SHA256 必须与
   `android/release-cert-sha256.txt` 一致。
7. App 1.2 是调试签名，不能覆盖安装 1.4。现有设备必须先卸载 1.2，再安装
   正式签名 1.4，并重新扫码绑定；1.3 正式签名用户可在线更新。发布说明
   校验强制要求 `卸载`、`1.2`、`安装`、当前正式版本、`正式签名`、
   `重新扫码`。
8. 通过公司文件服务器或 MDM 内部分发签名 APK，并记录版本号和 SHA-256。
9. 设备遗失或销售离岗时，在电脑端撤销设备并远程停用外呼服务。
10. App 1.4 修复部分安卓机扫码绑定只显示白色画面：扫码时 WebView 根节点
    和 `body` 必须保持透明，仅扫码取景层可见。排障时不能只看相机权限，
    还要确认页面根画布没有不透明背景遮住原生相机预览。

推荐发布命令：

```powershell
npm run release:dialer:build
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-dialer-release-signing.ps1
```

导出可转入企业密码库的恢复包：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File scripts/build-dialer-release.ps1 `
  -Action ExportRecoveryKit `
  -RecoveryKitPath <outside-repo>\lawlink-dialer-bundle `
  -RecoveryInstructionsPath <outside-repo>\lawlink-dialer-passphrase
```

AES、校验文件与含恢复口令的说明必须走两个 sibling 目录，不能同目录保存。
离线恢复不依赖 DPAPI/Credential Manager；必须显式指定 target：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File scripts/build-dialer-release.ps1 `
  -Action RestoreBackup `
  -EncryptedBackupPath <bundle>\lawlink-dialer-release-keystore.aes256 `
  -RecoveryPassphraseFile <passphrase>\RECOVERY-INSTRUCTIONS.txt `
  -RestoreKeystorePath <outside-repo>\lawlink-dialer-restored.jks `
  -RebuildLocalCredentials -CredentialPath <outside-repo>\restored.credentials.dpapi
```

恢复动作会创建唯一空 ASCII build/output root，并用恢复 JKS 执行
`clean assembleRelease`，不复用旧 APK。秘密路径必须是仓库外 canonical
path，路径组件不得包含 symlink/junction。

生成不可变 APK/清单与 latest 指针：

```powershell
node scripts/write-dialer-release-manifest.mjs `
  --apk android/app/build/outputs/apk/release/app-release.apk `
  --aapt D:\AndroidSdkLawLink\build-tools\35.0.0\aapt.exe `
  --apksigner D:\AndroidSdkLawLink\build-tools\35.0.0\apksigner.bat
```

## 7. 默认 SIM 与拨号边界

- 使用手机当前默认 SIM，不静默切换 SIM。
- 双卡手机首次启用时由销售确认默认外呼卡。
- 固定电话、总机和无效号码不会下发到手机。
- 手机只执行服务端下发且未过期的单条指令，不下载完整公海名单。
- 不录音、不转写、不读取联系人或短信。
- 通话期间使用独立心跳线程，避免长通话被电脑端误判为离线。
- 设备恢复心跳时自动收敛掉线前悬挂的活动指令，并要求销售人工复核后继续。

## 8. 上线前真机矩阵

至少覆盖华为/荣耀、小米、OPPO/vivo、三星各一台真机，并验证：

- 锁屏和亮屏状态。
- 已开启和未开启后台拨号权限。
- 前台服务通知。
- 默认 SIM 与双卡。
- 省电策略和自启动限制。
- 长通话期间电脑端仍保持设备在线。
- 通话记录回写延迟。
- 权限撤销、网络断开和设备撤销后的安全停止。

生产环境保持不动，须另行取得部署授权。
