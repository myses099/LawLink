# 自动外呼设备生命周期、扫码绑定与在线更新设计

## 目标

- 每个销售只显示和持有一台有效外呼手机。
- 一台手机同一时间只能绑定一个销售账号。
- 销售无需查看或填写服务器地址和设备码，只通过后台二维码绑定。
- 手机解绑后，服务器设备立即撤销并从销售界面消失。
- 电脑端和手机端均提供暂停、继续，并操作同一服务端会话。
- 手机 App 显示法定代表人，并在发现新版本时提示用户手动确认更新。
- 使用小米系统电话界面完成通话，保持正常声音和系统挂断能力。
- 将已验证的绑定、发布和真机验收流程写入可复用 Skill。

## 现状与根因

### 设备重复

生产库中左子轩、胡宝、陈双庆均各有两条未撤销设备。原因包括：

- 手机端“解除本机绑定”只清除本地凭证，没有调用服务器撤销设备。
- `CrmDialDevice` 没有手机指纹、活动指纹唯一约束或每销售活动设备唯一约束。
- 每次重新配对都会创建新设备记录。
- 历史记录可以保留用于审计，但撤销后不应继续显示给销售。

### 无声音和无挂断

当前 Android 服务通过 `ACTION_CALL` 拉起系统电话。通话声音和挂断由系统电话应用负责。

最近多次销售外呼呈现固定 25 秒、`UNKNOWN`、无 CallLog 的模式，与
`CALL_START_TIMEOUT_MS=25_000` 完全一致。根因判断是系统电话界面没有
成功从后台拉起，常见原因是小米“后台弹出界面”权限或后台 Activity 限制。
当前实现随后把等待时间当作通话时长，产生误导。

## 产品决策

- 电脑端和手机端都提供暂停/继续，两端操作同一服务端会话。
- 系统电话继续负责声音和挂断，不将 LawLink 改为默认电话应用。
- 首次正式签名升级需要卸载现有调试签名 `1.2` 后重新安装和绑定。
- 所有销售和用户界面只显示当前唯一有效设备。
- 历史设备记录不物理删除，只撤销和隐藏，保留审计。

## 设备身份与唯一性

### 手机指纹

- Android 端根据 `Settings.Secure.ANDROID_ID`、应用包名和域分离盐生成 SHA-256 哈希。
- 仅上传哈希，不上传原始 `ANDROID_ID`、IMEI、序列号或其他永久设备标识。
- 相同正式签名、相同应用和相同手机重装后应得到相同指纹。

### 数据模型

`CrmDialDevice` 增加：

- `fingerprintHash String? @db.VarChar(64)`：新绑定设备的指纹哈希。
- `revocationReason String?`：例如 `DUPLICATE_CONSOLIDATION`、
  `USER_UNBIND`、`ACCOUNT_SWITCH`。

通过 PostgreSQL 部分唯一索引保证：

- `fingerprintHash` 在 `revokedAt IS NULL` 且非空时全局唯一。
- `userId` 在 `revokedAt IS NULL` 时唯一。

存量无指纹设备允许存在到完成迁移，但不应继续显示给销售。

### 绑定规则

二维码令牌兑换时：

1. 校验令牌存在、未使用、未过期且账号仍有 CRM 读写权限。
2. 查找同指纹的有效设备。
3. 如果该手机绑定其他账号，拒绝并提示先由原账号解绑。
4. 如果该手机绑定当前账号，拒绝重复绑定并提示先解绑原设备。
5. 如果当前账号已有其他有效设备，拒绝并提示先解绑已有手机。
6. 校验通过后在同一事务中创建新设备、记录新令牌哈希并使二维码失效。

解绑时先调用服务器撤销接口；服务器成功后手机清除本地凭证。撤销后的设备
立即从所有销售界面消失。

## 扫码绑定

### 电脑端

- 保留“生成绑定二维码”入口。
- 服务端生成 5 分钟有效、一次性的随机令牌。
- 使用服务端二维码库生成 SVG 或 data URL。
- 界面只显示二维码、有效期和刷新按钮，不显示设备码。
- 二维码内容不包含服务器地址、用户 ID、密码或其他账号资料。

### 手机端

- 服务器地址作为正式构建配置写入 Android 安装包。
- 删除销售可见的服务器地址和设备码输入框。
- 使用兼容 Capacitor 7 的
  `@capacitor-mlkit/barcode-scanning@7.5.0` 调起摄像头扫码。
- 扫码成功后自动提交：
  - 一次性二维码令牌
  - 手机指纹哈希
  - 设备名称、Android 版本、App 版本
- 相机权限被拒绝时只显示进入系统设置的指引。
- 绑定成功后自动关闭扫码页，并显示当前绑定账号和设备状态。

## 手机解绑与设备撤销

- 新增设备 Bearer Token 鉴权的撤销接口。
- `clearPairing()` 先请求服务器撤销：
  - 成功：清除本地安全存储并停止前台服务。
  - 网络失败：提示稍后重试，不静默清除本地凭证，避免服务器残留幽灵设备。
- 电脑后台撤销设备后，手机下一次心跳收到 `401 INVALID_DEVICE` 时自动清除本地凭证并停止服务。
- 销售界面只查询 `revokedAt IS NULL` 的设备，并且每销售最多一条。

## 暂停、继续与状态同步

- 手机新增设备 Token 鉴权的会话暂停和继续接口。
- 电脑和手机复用同一服务端会话状态机。
- 当前有活动通话时点击“暂停”：
  - 停止下发下一条。
  - 不强制挂断系统电话。
  - 当前通话继续回写结果。
- 无活动通话时点击“暂停”：立即停止领取公海数据。
- 暂停后电脑和手机都显示“继续”。
- 手机离线时禁止继续。
- “启动/停止后台服务”与“暂停/继续会话”保持两个独立操作：
  - 前者控制设备轮询。
  - 后者控制 CRM 是否获取下一条数据。

## 系统电话可靠拉起

- 继续使用系统电话应用负责声音、音频路由和系统挂断按钮。
- 拨号前执行权限与后台运行检查。
- 后台拨号通过高优先级全屏通知启动受控拨号 Activity，再由 Activity
  调用 `ACTION_CALL`。
- 增加必要的全屏通知权限与 Activity 锁屏显示配置。
- 如果 10 秒内系统电话状态仍为 `IDLE`：
  - 指令标记为 `FAILED`。
  - `failureCode=SYSTEM_DIALER_NOT_OPENED`。
  - 时长与进度均为 0。
  - 手机 UI 和电脑 UI 明确提示检查小米“后台弹出界面”权限。
- 不在 25 秒等待后生成伪造的 25 秒 `UNKNOWN` 通话。
- 只有出现系统电话活动状态及 CallLog 证据后，才允许记录
  `CONNECTED`、`SHORT_CALL` 或 `NO_ANSWER`。

## 法定代表人

- `CrmDialCommand` 增加 `legalRepresentativeSnapshot String?`。
- 创建指令时优先保存 `Client.legalRep`，缺失时取
  `EnterpriseArchive.legalRepresentative`。
- 设备指令响应包含该快照。
- Android 当前呼叫卡片显示“法定代表人：xxx”。
- 历史指令不因法人后续修改而变化。

## App 在线更新

### 固定下载地址

- APK：
  `https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk`
- 更新清单：
  `https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.json`

### 更新清单

清单包含：

- `versionCode`
- `versionName`
- `apkUrl`
- `sha256`
- `minSupportedVersionCode`
- `publishedAt`
- `releaseNotes`

### App 行为

- App 启动、回到前台和定期检查更新。
- 仅当远端 `versionCode` 大于当前版本时显示更新提示。
- 用户点击“下载并更新”后：
  1. 后台下载 APK。
  2. 校验长度与 SHA256。
  3. 使用 FileProvider 拉起 Android 系统安装器。
  4. 用户手动确认安装。
- 不支持静默安装。
- 清单缺失、格式错误、下载失败或哈希不一致时保持当前版本，并记录可诊断错误。
- 新手机始终从 latest APK 安装最新版，再扫码绑定。

### 发布快照与原子指针

- 发布脚本只把 caller APK 复制一次到临时 snapshot；aapt、apksigner、
  SHA256 和所有输出复制都使用该 snapshot。
- 本地产物固定保存为
  `.release/dialer/v<versionCode>/<sha256>/lawlink-dialer-v<versionCode>.apk`
  与同名 JSON；同一路径已存在时只允许内容一致，不允许覆盖。
- 对 App 暴露的 `apkUrl` 继续使用固定的
  `lawlink-dialer-latest.apk`。`.release/dialer/latest/` 是按文件原子替换的
  发布指针；先替换 APK，再替换 JSON，不使用先删除再重命名的窗口。
- 所有临时文件与目标位于同一目录，写入后 fsync，再原子 rename。
- 清单生成前必须用 apksigner 验证 v1/v2、唯一签名者及证书 SHA256，
  并与 `android/release-cert-sha256.txt` 精确一致。

### 正式签名

- 生成固定的正式 release keystore，密钥不进入 Git。
- `build.gradle` 只从
  `KEYSTORE_PATH`、`STORE_PASSWORD`、`KEY_PASSWORD`、`KEY_ALIAS`
  子进程环境读取。`gradle.taskGraph.whenReady` 检查解析后的任务图，
  任一 release signing/package/assemble/bundle/build 任务缺变量即 fail
  closed；任务缩写不能绕过。
- `scripts/build-dialer-release.ps1` 解密仓库外 DPAPI CurrentUser 凭据，
  但先用无签名变量的独立 Gradle 子进程执行 `clean/testDebugUnitTest`，
  之后只向 `assembleRelease` 子进程注入上述变量；仓库内不保存
  `keystore.properties` 或明文口令。
- 使用随机恢复口令创建 AES-256 + HMAC 的可携 keystore bundle。恢复口令
  同时存入 DPAPI CurrentUser 文件和 Windows Credential Manager；备份必须
  解密到临时目录并通过 keystore hash 与证书比对。
- `-ExportRecoveryKit` 在仓库外生成 AES bundle 与仅当前用户可读的一次性
  恢复说明，两者分别位于 sibling 目录，任何目录都不同时包含 AES 与
  恢复口令；便于分通道转入企业密码库，不向 stdout 输出恢复口令。
- `-RestoreBackup` 使用显式 `-RecoveryPassphraseFile` 或 SecureString，
  不读取 DPAPI/Credential Manager；解密到显式 target 后创建唯一空 ASCII
  build/output root，通过恢复 JKS 独立环境执行 `clean assembleRelease`，
  按 `LAWLINK_ANDROID_BUILD_ROOT` 定位实际 APK，并同时比对恢复 JKS、固定
  证书和 APK 签名证书。可选 `-RebuildLocalCredentials` 写入指向恢复 JKS 的
  DPAPI CurrentUser 记录。
- 所有秘密路径先规范化，必须位于仓库外，且路径组件不得包含 symlink 或
  junction。仓库忽略 `*.p12`、`*.pfx`。
- Windows ASCII 构建路径在本地固定卷创建唯一
  `LawLinkRepoBuild-<guid>` NTFS junction 指向仓库。创建后校验映射的
  `settings.gradle`、`gradlew.bat`、`variables.gradle`，在 `android/build`
  写删探针并成功运行 `gradlew help`；任一失败立即删除 junction 并报错。
  清理只删除 junction link，不递归删除，也不影响源仓库。Gradle 子进程的
  `TEMP`/`TMP` 指向短 ASCII 本地临时根，避免 JDK loopback socket 路径失败。
- 所有 Gradle 调用使用 `--console=plain`。Fail-closed 任务摘要连续执行
  3 轮，并覆盖 `aR`、`packageRelease`、`bundle`、`assemble`、`build`、
  `signingReport`。
- 首个正式签名版本为 App `1.3`，`versionCode=4`。
- 现有调试签名 `1.2` 手机不能覆盖安装 1.3；更新说明必须明确要求先卸载
  1.2，再安装正式签名 1.3，并重新扫码绑定。

## 存量数据迁移

发布前备份数据库、案件存储、导入文件和运行配置。

设备合并规则：

1. 按销售账号分组有效设备。
2. 优先保留在线设备。
3. 全部离线时保留最近心跳设备。
4. 如果心跳相同，保留版本更新、创建时间更晚的设备。
5. 其余设备写入 `revokedAt` 和 `revocationReason=DUPLICATE_CONSOLIDATION`。
6. 历史会话、指令、尝试和审计不删除。
7. 清理完成后创建活动设备唯一索引。

## 错误处理

- 二维码过期、重复使用、跨账号占用、当前账号已有设备均返回明确业务错误。
- 设备指纹缺失时不创建新设备。
- 暂停/继续网络失败时不进行错误的本地长驻状态切换。
- 系统电话未拉起明确失败，不猜测接通。
- 更新失败不退出 App、不删除当前凭证。
- 解绑失败不清除本地凭证，避免服务器残留设备。

## 测试策略

### 服务端

- 二维码过期、重复使用和并发兑换。
- 一台设备跨账号重复绑定被拒绝。
- 同一销售第二台设备绑定被拒绝。
- 撤销设备后列表不可见。
- 手机解绑与服务器撤销一致。
- 设备会话暂停/继续权限和状态转换。
- 法人快照生成与回填。
- 活动设备部分唯一索引的 PostgreSQL 并发测试。

### Android

- 指纹计算稳定且不传输原始设备标识。
- 扫码结果解析与异常二维码拒绝。
- 暂停/继续接口调用与失败提示。
- `ACTION_CALL` 启动失败和 10 秒未拉起判定。
- 法定代表人显示。
- 更新版本比较、下载哈希与安装 Intent。

### UI

- 销售端只显示一台当前设备。
- 不显示服务器地址、设备码和历史撤销设备。
- 电脑和手机暂停/继续状态一致。
- 更新提示仅在有新版本时出现。

### 真机

仅使用指定测试号 `19232796077`：

1. 正式签名 `1.3` 安装。
2. 电脑生成二维码，手机扫码绑定。
3. 重复绑定被拒绝。
4. 手机解绑后电脑立即不再显示设备。
5. 电脑和手机分别执行暂停、继续。
6. 系统电话界面正常出现，有声音，可使用系统挂断。
7. 法人姓名显示。
8. 模拟新版本清单，确认 App 提示更新并拉起系统安装器。

全程禁止使用真实公海客户进行电话测试。

## 发布与回滚

1. 备份并校验数据库、storage、imports 和 runtime config。
2. 先在隔离 schema/本地 PostgreSQL 验证迁移与唯一索引。
3. 部署兼容服务端，旧 App 暂时继续可用。
4. 完成重复设备合并。
5. 构建并检查 ARM64 NAS 镜像。
6. 切换运行时，验证 init migration、`/api/health`、`/api/ready` 和 `/login`。
7. 发布正式签名 APK、latest APK 和 latest 清单，公网回下载核对 SHA256。
8. 销售逐台卸载旧 `1.2`、安装 `1.3`、扫码重绑。
9. 保留旧镜像和数据库备份用于回滚。

## 文档与 Skill

功能通过真机验收后，将以下流程自动写入
`lawlink-dialer-phone-qa` Skill：

- 正式签名 APK 构建与升级。
- 二维码绑定和解绑。
- 一机一账号与旧设备合并。
- 手机/电脑暂停继续同步。
- 系统电话界面、声音和挂断验收。
- latest 清单、公网 APK 哈希和在线更新验证。

后续同类发布不等待用户提醒，成熟流程应主动回写 Skill。
