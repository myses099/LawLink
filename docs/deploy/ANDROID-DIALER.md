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
| `FOREGROUND_SERVICE` | 保持受控外呼服务运行 |
| `FOREGROUND_SERVICE_PHONE_CALL` | 声明通话类前台服务 |
| `INTERNET` | 与 LawLink HTTPS 服务通信 |

严禁加入 `READ_CONTACTS`、`READ_SMS`、`RECEIVE_SMS` 或 `SEND_SMS`。
如厂商系统要求额外的后台运行授权，应由管理员在受管手机上手工开启，
不得通过申请更宽的隐私权限绕过。

## 4. 开发环境

- Node.js 20 以上。
- JDK 17。
- Android SDK Platform 35 和对应 Build Tools。
- 设置 `ANDROID_HOME` 或 `ANDROID_SDK_ROOT` 指向 Android SDK。
- 将 `adb`、`sdkmanager` 和 Gradle 包装器所在环境加入 `PATH`。

当前构建机已检测到 JDK 17，但尚未检测到 Android SDK。未安装 Android SDK
时不可生成 APK，这是当前唯一已知的本机构建前置条件。

当前仓库位于含中文的 Windows 路径。`android/gradle.properties` 已按 Android
Gradle Plugin 的要求显式启用 `android.overridePathCheck=true`。如果换到其他
构建机，建议优先使用纯 ASCII 路径；该覆盖参数只解决路径检查，不改变 Android
对文件名和资源路径的限制。

## 5. 同步与构建

```powershell
npm install
npx cap sync android
cd android
.\gradlew.bat testDebugUnitTest
.\gradlew.bat assembleDebug
```

调试 APK 输出：

```text
android/app/build/outputs/apk/debug/app-debug.apk
```

正式内部分发必须使用公司固定签名，不能把分发版本与调试签名混用。

## 6. 签名与内部分发

1. 在受控管理员电脑生成公司外呼应用专用 keystore。
2. keystore、口令和 `keystore.properties` 只保存在公司密码库，不提交 Git。
3. 在 `android/app/build.gradle` 中从本机属性文件读取签名配置。
4. 每次升级保持同一 `applicationId` 和同一签名证书，避免覆盖安装失败。
5. 通过公司文件服务器或 MDM 内部分发签名 APK，并记录版本号和 SHA-256。
6. 设备遗失或销售离岗时，在电脑端撤销设备并远程停用外呼服务。

推荐发布命令：

```powershell
cd android
.\gradlew.bat assembleRelease
```

## 7. 默认 SIM 与拨号边界

- 使用手机当前默认 SIM，不静默切换 SIM。
- 双卡手机首次启用时由销售确认默认外呼卡。
- 固定电话、总机和无效号码不会下发到手机。
- 手机只执行服务端下发且未过期的单条指令，不下载完整公海名单。
- 不录音、不转写、不读取联系人或短信。

## 8. 上线前真机矩阵

至少覆盖华为/荣耀、小米、OPPO/vivo、三星各一台真机，并验证：

- 锁屏和亮屏状态。
- 前台服务通知。
- 默认 SIM 与双卡。
- 省电策略和自启动限制。
- 通话记录回写延迟。
- 权限撤销、网络断开和设备撤销后的安全停止。

生产环境保持不动，须另行取得部署授权。
