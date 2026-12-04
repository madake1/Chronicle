# Chronicle 日常维护

## 启动、使用与关闭

- 电脑单独使用时，双击便携目录的 `Start-Chronicle.bat`。需要手机同步时，用当前安装目录的 `Start-LAN-Chronicle.cmd` 启动，同一份库只开一个实例。当前 LAN 启动器会在服务就绪后打开浏览器。也可访问 `http://127.0.0.1:4173/`。LAN 窗口输入 `quit` 停止，普通便携服务用 `Stop-Chronicle.bat` 停止。退出浏览器不等于停服。
- 手机与电脑在同一家庭网络时，点任一一级页面顶部的「同步」。已配对时会提交手机离线新建知识、核对回执并检查电脑是否有新版副本；待提交数为零也可拉取。同步失败先看提示，再查电脑是否运行、两端 Wi-Fi、监听 IP 和端口。已配对但暂时连不上时，保留配对和本地资料，恢复连接后重试。
- 出门可阅读上次的副本、搜索和录入新知识。手机新稿及附件留在本地 Outbox，等待手动同步。电脑已有记录在手机只读，新增作品仍在电脑完成。回执未知代表电脑可能已经写入，保留原操作并重试查询，避免重复录入。

## 在哪里找文件

以当前 Windows 便携程序所在目录为安装根。先检查启动脚本和配置的实际路径，迁移时还要核对 Windows 路径大小写、网络和权限。以下为已核对的目录结构，证书详情、设备凭据与实际 IP 留在本机。

| 内容 | 定位方法 |
| --- | --- |
| 程序与版本 | `app/`、`runtime/`、根目录 `version.json`。普通便携配置见 `chronicle.config.json`，LAN 启动脚本另有环境变量。 |
| 正式 SQLite | LAN 启动脚本的 `CHRONICLE_DATA_DIR`，当前是根目录下的 `data/chronicle.sqlite`。地图使用单独的 `Atlas/`，日志在 `Logs/`。 |
| LAN 配置 | `CHRONICLE_LAN_CONFIG` 当前指向 `Config/lan.json`。读其中的 `address`、`prefix`、`port`；当前 LAN 端口是 4193。 |
| 证书、私钥、授权 | 分别由 `lan.json` 的 `certificate`、`key`、`state` 指向；当前授权文件叫 `devices.json`。配置中的相对路径依服务进程工作目录解析，迁移时宜用绝对路径。 |
| 备份和安装包 | 当前根目录的 `Backups/` 与 `Installers/`。正式 Android 签名和密码保存在仓库外的 Windows 受保护凭据目录。 |

从源码或新构建的便携包开始时，LAN 启动器和私有配置需要按本机环境准备。以正式模式运行 `server.mjs`，显式设置已有资料目录 `CHRONICLE_DATA_DIR`、LAN 配置 `CHRONICLE_LAN_CONFIG` 及 `CHRONICLE_INIT=0`。普通桌面入口继续只监听本机。LAN 监听仅绑定选定的私网 IPv4 和网段，保持防火墙限制在家庭专用网络，不在路由器做端口转发。

## 配对、换网络及证书

1. Windows 用 `Get-NetIPAddress -AddressFamily IPv4` 查看正在连接家庭网络的网卡、IPv4 和前缀长度。比对 LAN 启动时显示的 `TLS 地址:端口`。可在路由器为电脑的家庭网卡设置 DHCP 地址保留，避免重启后 IP 改变。
2. 在 LAN 窗口输入 `pair` 生成八位一次性配对码，五分钟有效、五次机会。手机「同步设置」填电脑 IPv4、LAN 端口、电脑显示的证书 SHA-256 和配对码。配对码用后失效。手机后续用长期设备 token 认证，电脑授权状态存 token 摘要。Library ID 是权威库身份，用于把副本、Outbox 和回执绑定到同一资料库。设备授权与该身份各有用途。
3. 在电脑本机查看证书实际期限、SAN 和指纹。将下面的路径参数换成 `lan.json` 中 `certificate` 指向的文件。也可以直接对照 LAN 启动输出的指纹。

   ```powershell
   openssl x509 -in "<证书 PEM>" -noout -dates -fingerprint -sha256 -ext subjectAltName
   ```

4. 换路由器后先确认 IP、前缀及防火墙。IP 或证书变更时，正常停止 LAN 服务，备份现有配置。修改 `address`、`prefix` 及需要变动的 `port`，使用 [LAN 联调文档的 OpenSSL 命令](LAN_SYNC.md#windows-合成联调)生成含新 IP SAN 的新证书及私钥，替换配置引用。只换证书时也要核对 SAN。启动后在电脑屏幕核对新指纹，再在手机同步设置重新配对。证书不符时保持校验，勿改用 HTTP。
5. 用 `devices` 查看设备标识，用 `revoke <id>` 撤销旧设备。只有需要撤销所有手机时才用 `revoke all`。不要提交实际配对码、token、私钥、授权文件或真实资料库。

## 备份、恢复及换电脑

1. 先核对所有手机待同步项。可连接原电脑时，先同步并确认对象、附件和回执，再做桌面 SQLite 快照。手机菜单的 SQLite 导出只含当前资料库或副本；另用「导出待提交原稿 ZIP」保存未完成记录、图片及回执。原稿包可人工核对，不能当作可自动恢复的 SQLite 库，也不要将未知回执的稿件作为新操作重录。这些备份含私密内容，应保管在用户控制的存储中。
2. 桌面使用支持 WAL 的备份命令，恢复前停止整个桌面及 LAN 服务。下面从安装根运行，源码环境也可以用 `node scripts/personal-library.mjs`。根目录没有备份文件夹时先创建。文件名应独立，不覆盖以前的快照。恢复到已有库时必须另外提供恢复前备份文件；恢复到新电脑时目标必须是空目录，省略最后一个参数。

   ```powershell
   .\runtime\node.exe .\app\scripts\personal-library.mjs backup formal .\data .\Backups\snapshot.sqlite
   .\runtime\node.exe .\app\scripts\personal-library.mjs restore formal .\data .\Backups\snapshot.sqlite .\Backups\before-restore.sqlite
   ```

3. 同一路径通过受支持的恢复流程会保留权威 Library ID，恢复后写同步暂停。LAN 启动时可验证并重新绑定恢复后的文件身份。换电脑或路径变化时，旧授权文件绑定原库路径和文件身份，不能直接移来使用；将它留作私下备份，在新 LAN 配置中指定全新的授权状态文件。服务从已恢复的 schema 3 库读取原 Library ID 再建立授权，手机经核对后重新配对。严禁为绕过绑定手工改 Library ID 或随意替换正在使用的库文件。如果只剩 schema 2 备份且原权威库已丢失，先停止迁移并核对原库身份及待处理稿，不能假设新库能找回旧回执。
4. 已暂停的权威库仍能下载和查询现存回执。对照恢复前备份、手机原稿和回执，处理所有未知操作。恢复会导入备份当时的内容，备份之后的回执可能不在里面。确认后停服，用原 Library ID 显式恢复写入，再重启。

   ```powershell
   .\runtime\node.exe .\app\scripts\personal-library.mjs resume-sync-after-review formal .\data "<核对后的 Library ID>"
   ```

跨电脑迁移未做实机全流程验收，先用合成库演练。保留原电脑、原备份和手机资料，避免以清除手机数据解决迁移。

## 版本、签名和升级

- `v10.0.0` 是稳定**源码**归档标签。此次源码归档沿用桌面内部版本 `9.2.0` 和 Android `10.0.0-alpha.4`（versionCode `1000007`）。当前在用 Windows 包的源码提交为 `63254b3`，手机为 `231b057`。安装包的准确来源看 Windows 根目录 `version.json` 和 Android APK 的 `assets/build-info.json`。本次归档不代表已部署，也不发布公开 Release。
- 固定源码提交后，运行 `npm ci` 和 `npm test`。Windows 使用 `scripts/build-portable.ps1 -Ref <SHA>`。Android 用仓库中的 `android/build.ps1` 与原有私有签名，构建环境和参数见源码的 `android/README.md`。用 `Get-FileHash -Algorithm SHA256` 核对包，用 `apksigner verify --print-certs <APK>` 核对 Android 证书。升级须保持应用 ID 和签名，使用更高的 versionCode 做覆盖安装。
- 桌面 V9.2/alpha.3（schema 2）无法接收 alpha.4 的知识上传；alpha.4 权威端启用上传后使用 schema 3，继续提供 schema 2 手机快照。旧 alpha.3 手机可读兼容快照，但无法识别 alpha.4 的 Outbox。先升级并核对电脑权威库与备份，再验证手机连接。回退前先处理或导出待同步原稿，保留升级前备份；不能让旧桌面或旧手机包直接接管更高版本的在用数据。
- 第二台 Windows 实机、物理断网、跨电脑迁移尚未验证。家庭电脑正常关机、次日启动后能否继续同步，由用户日常使用核对。隔离验证记录见 [LAN 沿革](LAN_SYNC.md) 和 [alpha.4 验收](LAN_SYNC_ALPHA4_DESIGN.md)。

## Android 模拟器 UI 验收

后续 [Issue #31](https://github.com/madake1/Chronicle/issues/31) 和 [Issue #32](https://github.com/madake1/Chronicle/issues/32) 优先复用 `Chronicle_UI_QA_API35`。该 AVD 使用 Android 15（API 35）Google APIs x86_64，初始竖屏配置为 1080 × 2400、420 dpi。当前缺少真实手机的分辨率与显示密度数据，1080 × 2400 是临时基线。获取手机的 `wm size`、`wm density` 和实际显示缩放后，可调整专用 AVD 的配置。系统键盘、手势导航、字体缩放和厂商定制行为仍需按需在实机确认。

### 环境和启动

SDK、JDK、AVD 与构建产物放在软件盘 `D:\dev\Android`。首次配置时，使用 SDK 的 `cmdline-tools\latest\bin\sdkmanager.bat` 安装 `system-images;android-35;google_apis;x86_64`，用 `avdmanager.bat create avd -n Chronicle_UI_QA_API35 -k "system-images;android-35;google_apis;x86_64" -d pixel_6` 建立配置。在专用 AVD 的 `config.ini` 中设置 `hw.lcd.width=1080`、`hw.lcd.height=2400`、`hw.lcd.density=420` 和 `hw.keyboard=no`。

```powershell
$env:ANDROID_HOME = 'D:\dev\Android\sdk'
$env:JAVA_HOME = 'D:\dev\Android\jdk\jdk17'
$qa = 'D:\dev\Android\ChronicleQA'
$env:ANDROID_AVD_HOME = Join-Path $qa 'avd'
$emu = Join-Path $env:ANDROID_HOME 'emulator\emulator.exe'
$adb = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'
& $emu -list-avds
& $emu -accel-check
& $emu -avd Chronicle_UI_QA_API35 -port 5556 -no-snapshot -gpu software
```

启动命令占用终端。另开 PowerShell 执行下列命令，沿用上面的变量定义。若 5556 被占用，选可用偶数端口并同步更新序列号。

```powershell
$serial = 'emulator-5556'
& $adb devices -l
$avdName = (& $adb -s $serial emu avd name | Select-Object -First 1)
if ($avdName -ne 'Chronicle_UI_QA_API35') { throw 'ADB 目标不是 Chronicle QA AVD' }
& $adb -s $serial shell getprop sys.boot_completed
& $adb -s $serial shell wm size
& $adb -s $serial shell wm density
```

`sys.boot_completed` 返回 `1` 后再安装。Windows 优先使用 Windows Hypervisor Platform。若 `-accel-check` 未报告可用加速，由管理员启用 Windows 功能 `HypervisorPlatform`，保存其他工作并重启后复查。参见 [Android Emulator 加速配置](https://developer.android.com/studio/run/emulator-acceleration)。

### 合成数据和冒烟命令

在包含 `-UiQa` 的 Android UI 工作树根目录执行。该参数使用 `com.chronicle.knowledge.uiqa` 和应用自己的数据目录。使用仅供 QA 的 PKCS12 签名，口令从本机受保护的凭据载入 `CHRONICLE_ANDROID_SIGNING_PASSWORD`。本机 QA 密钥为 `$qa\uiqa.p12`，口令由同一 Windows 用户保存在 `$qa\uiqa-password.dpapi`。虚拟机保持无个人账号、无正式资料、无正式 LAN 配对。所有 ADB 操作指定已核对的模拟器序列号。

```powershell
npm ci
npm test
$env:CHRONICLE_ANDROID_SIGNING_PASSWORD = Get-Content "$qa\uiqa-password.dpapi" |
    ConvertTo-SecureString | ConvertFrom-SecureString -AsPlainText
try {
    ./android/build.ps1 -UiQa -Keystore "$qa\uiqa.p12" -OutputRoot "$qa\build"
} finally {
    Remove-Item Env:CHRONICLE_ANDROID_SIGNING_PASSWORD
}
$fixture = Join-Path $qa "chronicle-synthetic-$([guid]::NewGuid().ToString('N')).sqlite"
node android/synthetic-snapshot.mjs $fixture
$apk = Read-Host '粘贴本次构建输出的 UI QA APK 完整路径'
& $adb -s $serial install -r $apk
& $adb -s $serial push $fixture /sdcard/Download/chronicle-qa.sqlite
& $adb -s $serial shell am start -W -n com.chronicle.knowledge.uiqa/com.chronicle.knowledge.MainActivity
```

1. 在空 QA 库通过菜单「导入桌面备份」，在系统文件选择器选 `Download/chronicle-qa.sqlite` 并确认。检查长标题作品和时间轴，滑动后打开卡片。切换知识库，打开「合成知识」，核对正文、图片及层级标签。
2. 新建手机草稿，点击输入框确认软键盘可见，输入 `QA smoke title` 和合成正文。按返回键收起键盘后保存，重新打开核对文字。已导入的桌面知识与新建草稿分别检查。
3. 用 `adb shell uiautomator dump` 取原生控件坐标，WebView 内部坐标可按截图定位。点击用 `input tap X Y`，滑动用 `input swipe X1 Y1 X2 Y2 350`，输入示例用 `input text QA%ssmoke%stitle`，收键盘用 `input keyevent KEYCODE_BACK`。每条命令的前缀均为 `& $adb -s $serial shell`。键盘开、关和保存后各截图一次。使用 `pull` 将 PNG 原样保存到 Windows。

```powershell
& $adb -s $serial shell screencap -p /sdcard/Download/chronicle-ui.png
& $adb -s $serial pull /sdcard/Download/chronicle-ui.png "$qa\chronicle-ui.png"
& $adb -s $serial emu kill
```

重复安装保留 QA 数据。需要从空库重测时，先核对 AVD 名和包名，再对该 AVD 的 `com.chronicle.knowledge.uiqa` 执行 `pm clear`。记录 APK 所含源码提交、分辨率、密度、WebView/输入法、截图与结果。#31 另加足够长的合成草稿，检查正文中段的返回、编辑、标题、标签、保存和键盘遮挡。#32 用已标记的合成知识与无标签草稿，验证补标签、搜索、专题组合和重置。

### 2026-12-04 基线记录

- 复用 `D:\dev\Android\sdk` 的 Platform 35、Build Tools 36.0.0、ADB 37.0.1 和 Emulator 37.1.11。补齐命令行工具和 Android 15 Google APIs x86_64 镜像 r9。原 API 37.1 镜像目录仅有安装残留。AVD 配置和产物位于 `D:\dev\Android\ChronicleQA`。
- 源码 `2a2e63859cc6` 的 `10.0.0-alpha.4`（versionCode `1000007`）已通过 `-UiQa` 构建、签名验证及包名检查。`npm test` 通过 62 项，合成快照通过 SQLite `quick_check`。
- 主机固件虚拟化已启用，`emulator -accel-check` 未发现可用加速。Emulator 37.1.11 在软件模式下启动崩溃（`0xC0000005`）。单独解包的 37.3.10 默认拒绝软件 CPU 模式，显式开启其 TCG 后也在 ADB 上线前以同一错误退出。当前会话运行 DISM 返回 740，需要管理员权限。请在管理员 PowerShell 启用 Windows Hypervisor Platform 并在方便时重启。

```powershell
Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All -NoRestart
```

重启后 `emulator -accel-check` 返回 0，确认 WHPX 10.0.22631 可用。用原 SDK 的 Emulator 37.1.11 和 `-no-window -no-snapshot -gpu software` 启动独立 AVD，ADB 确认 Android API 35、1080 × 2400、420 dpi。该次运行的 WebView 为 124.0.6367.219，输入法为 `com.google.android.inputmethod.latin`。

- **安装和导入通过。** ADB 安装 QA 包，从空库通过系统文件选择器导入合成快照，作品库显示 11 项。点击跨纪元作品后可读完整长标题、简评及年代。
- **触控和筛选入口通过。** 在时间轴上向左滑动，窗口由「公元前 5 年 — 4 年」移至「1 年 — 8 年」，点击卡片进入详情。知识详情显示合成正文、子级标签与关联作品，筛选弹层能展开上下级标签。本次合成附件为 1×1 像素，未据此判断正常尺寸图片的显示质量。
- **输入、键盘及持久化通过。** 用 ADB 输入草稿标题和正文。截图确认键盘弹出时焦点在正文且保存仍可见，系统返回键收起键盘后标题与正文保留。点击保存，强制停止 QA 应用后重启，重新打开后两段输入均可读。
- 截图位于 `D:\dev\Android\ChronicleQA\smoke-2026-12-04`，含键盘打开、关闭、重开详情及总览。模拟器内保留合成库和草稿以便复用。本轮覆盖 WebView → Bridge → Android 原生存储的模拟器路径。#31 的长文布局及 #32 的无标签逻辑仍按各自 Issue 验收，模拟器未与任何 LAN 实例配对。
