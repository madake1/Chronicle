# V10.1 家庭局域网手动同步

日常启动、证书与恢复见 [维护指南](MAINTENANCE.md)。操作字段、附件授权、冲突和回执详见 [Android 资料契约](ANDROID_BRIDGE.md)。下方历史测量仅记录当时环境。

电脑 Node.js 与 SQLite 是唯一权威端。完整同步需用桌面同进程的 LAN 监听，独立快照服务只提供下载。手机第一次同步要求空库。已配对副本在手机端只读打开，作品、作品笔记、作品与知识关联、知识、随记及两套标签的离线操作另存 Outbox。专题和时空标注由电脑维护。无自动或云同步。

- 先备份再升级电脑，核对 Library ID、证书与设备授权，然后覆盖升级手机。「仅下载快照」不会上传手机改动。「提交并同步」先查询或提交原操作，再核验快照。顶栏「同步」在已有配对副本上执行后者。
- 使用协议 2、schema 4。兼容既有 v1 知识新增载荷及 v2 操作。知识变更与作品分别检查 knowledgeCrud 和 workCrud。恢复暂停期间只能下载和查询已有回执。备份必须另存手机待提交 ZIP。
- 手机先保留冻结原稿和操作身份，遇到丢回执或快照失败时按原操作重试。电脑按库、操作 ID 和载荷哈希去重，同一事务写入资料和回执。冲突先核对副本，再明确确认修改或撤销过期删除。关联对象未就绪时先同步依赖。

## 结构和一致性

- `sync/spec.json` 固定协议 2、schema 4、表和列。服务器用 SQLite 只读事务生成确定顺序的结构记录，摘要为未压缩 UTF-8 JSON 的 SHA-256。无变化只回摘要；有变化返回 gzip 和已提交图片的 SHA-256、MIME 与字节数。SQLite 主文件、WAL、图片 BLOB 和服务端图片草稿租约不进入结构传输。
- `sync/snapshot.mjs` 对照当前迁移创建的正规 SQLite schema，未知表、列或其他 SQL 对象导致拒绝，保持源库原样。作品、标签、知识、专题及文章引用、关系、文档修订和时空标注原样序列化。图片内容仅通过绑定已配对设备的快照会话按哈希读取。每个设备至多一个会话，全局最多四个，三分钟过期。会话读事务固定结构和图片视图，电脑可继续写 WAL。比较过清空 BLOB 后传 SQLite 的方式，它会留下不可用的授权关系；逻辑行传输便于限额与校验。
- Android 在临时 SQLite 中按当前 schema 重建，局部复用前先核对 BLOB 哈希。结构解压上限 16 MiB，单图上限 8 MiB。SQLite 完整性、外键、引用、标签树、图片类型及 SHA-256 通过后，再用同源本地 WebView 的 ProseMirror schema 核对正文及附件授权。成功生成完整单文件后 checkpoint、关闭连接、清除空 sidecar、校验旧副本未变，再原子更新应用私有指针。副本使用只读 SQLite 连接，上一份副本留到下一次同步开始。损坏状态需要人工检查；未发布临时库不会在应用启动时取代旧库。 [Android AtomicFile](https://developer.android.com/reference/android/util/AtomicFile)
- `sync/server.mjs` 单独监听显式选定的 RFC1918 IPv4 和子网。权威库身份保存在配对状态中，并绑定文件路径和文件身份。发生文件替换时停止同步，由用户检查及重新绑定。配对码仅电脑屏幕显示，五分钟有效、五次机会、用后失效。TLS 校验电脑显示的证书 SHA-256、有效期和 IP SAN。手机的凭据存应用私有免备份目录，服务端保留随机凭据的摘要。证书变化需带外核对后重新配对。 [Android HTTPS 验证](https://developer.android.com/reference/javax/net/ssl/HttpsURLConnection)
- `LanSync.java` 是唯一 LAN 网络入口。WebView 仍只加载本地白名单资源；本机读写、旧库导入和同步副本按模式区分。仅在用户手动同步时上传。同步结束后页面显示本次成功同步的 HTTP 请求体、响应体字节和耗时。Android 无法提供应用层以外的链路流量。

## Windows 合成联调

在源码根目录运行 `npm ci`。安装或使用已有 OpenSSL。以下命令中的 IPv4 为示例，请换成家庭网卡实际地址。证书、私钥、配对状态和合成数据库都放进仓库外的当前用户私有目录，检查该目录权限。用新的目录和文件，不覆盖已有证书和资料。创建证书使用 IP SAN，保留私钥在电脑上。

```powershell
$ErrorActionPreference = 'Stop'
$area = Join-Path $env:LOCALAPPDATA 'Chronicle/LanSync-Test'
New-Item -ItemType Directory -Path $area
$ip = '192.168.1.20'
openssl req -config sync/tls.cnf -x509 -newkey rsa:2048 -nodes -days 90 -subj '/CN=Chronicle LAN' -addext "subjectAltName=IP:$ip" -keyout "$area/key.pem" -out "$area/cert.pem"
node android/synthetic-snapshot.mjs --lan "$area/synthetic.sqlite"
@{ address=$ip; prefix=24; port=4193; database="$area/synthetic.sqlite"; state="$area/devices.json"; certificate="$area/cert.pem"; key="$area/key.pem" } |
  ConvertTo-Json | Set-Content -Encoding utf8NoBOM "$area/config.json"
node sync/server.mjs "$area/config.json"
```

查看 Windows 家庭网卡的子网前缀和专用网络状态。只有经用户同意才配置防火墙，入站规则限制该 Node 程序、专用网络、选定本地 IPv4、端口及家庭子网，测试后移除。勿在路由器配置转发或 UPnP。若终端或防火墙要求授权，由用户操作。 [Microsoft 防火墙规则](https://learn.microsoft.com/powershell/module/netsecurity/new-netfirewallrule)

## Android 人工验收

1. 在 Android 15+ 覆盖安装同签名候选，保留 旧版 本地资料。通过右上角导出已有资料。尝试手动同步时，非空独立库应拒绝。日常手机使用机主用户内的应用层测试目录或独立测试构建完成首次合成同步。完整前台 UI 验收使用已有空资料的测试构建或专用测试机。
2. 手机与电脑连接同一家庭 Wi-Fi。电脑输入 `pair`，把电脑屏幕上的 IP、端口、证书 SHA-256 和一次性配对码填进手机右上角「同步设置」。核对错误证书及过期配对码失败。使用 `devices` 查看设备 ID，`revoke <id>` 撤销单一设备，`revoke all` 撤销所有设备，`quit` 停止监听。
3. 手动同步，核对作品、时间轴、知识、随记、标签、图片和专题引用，分别验证只下载与提交后刷新。不要退出未保存草稿来触发同步。记录 UI 的上下行请求体和耗时，进行不变、只改正文、加一图、重复和删除图场景。
4. 在独立测试包同步途中中止连接或强停，重开应看到旧副本或已经完整验证的新副本。磁盘不足通过下方可控注入验证。联网后手动重试。旧手机库的原文件始终独立保留。若校验提示本地副本被修改，保留旧资料并停止替换。
5. 执行 `node sync/benchmark.mjs` 可复现 Windows 本地测量。它使用真实本机 HTTPS、模拟手机重建和临时合成数据库，无须打开防火墙。Android 原生 TLS、安全存储、强停、覆盖安装和真实 Wi-Fi 性能必须另验。

### Windows 本机测量样本

Node.js 24、真实 loopback HTTPS、两张约 1 MiB 的 512×512 随机像素 PNG 加一张小合成图。以下为单次记录的收到和发送的 HTTP 请求体/响应体字节，包含控制 JSON，排除 HTTP/TLS/TCP 头和握手。临时占用是提交暂存库时观测到的 DB、WAL 和 SHM 总字节，排除既有副本。手机端按应用层体积显示，Wi-Fi 耗时和磁盘峰值仍待实测。

| 场景 | 请求体 B | 响应体 B | 图片数 | gzip B | 暂存 B | 耗时 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 首次 | 78 | 2,100,834 | 3 | 1,571 | 2,503,696 | 70 |
| 无变化 | 140 | 156 | 0 | 0 | 0 | 4 |
| 只改正文 | 140 | 1,816 | 0 | 1,573 | 2,503,696 | 63 |
| 新增一图 | 140 | 1,051,383 | 1 | 1,664 | 3,558,416 | 132 |
| 重复引用同图 | 140 | 1,913 | 0 | 1,670 | 3,558,416 | 72 |
| 删除图片 | 140 | 1,723 | 0 | 1,480 | 1,440,736 | 50 |
| 电脑中途写入 | 140 | 1,726 | 0 | 1,483 | 1,440,736 | 38 |
| 中止后保留旧文件 | 140 | 1,633 | 0 | 1,390 | 381,896 | 27 |

本地工具还覆盖证书不匹配、配对过期与次数、设备撤销、错误库/协议、未知 schema、图片损坏、解压上限和重复请求。中止场景在切换之前主动放弃暂存，未模拟实机断电或磁盘耗尽。

### 2026-12-02 Android 原生实机验收

Android 16 接家庭 Wi-Fi。Windows 端绑定物理 WLAN，ADB 只通过 USB 安装和启动测试；HTTPS 流量走 WLAN。网络和防火墙配置未改动。已用 ADB 同签名覆盖安装 alpha.3（安装前设备报告 alpha.2）。

后台入口为 `com.chronicle.knowledge.test/com.chronicle.knowledge.LibraryCheck`，由
`adb shell am instrument --user 0 -w` 启动于目标应用进程 `com.chronicle.knowledge`。测试 APK 以同一源代码编译生产 TLS、`LanSync`、`Library` 和 `SnapshotImport`，测试直接调用这些类。它在目标应用私有缓存中使用独立、随机命名的目录，使用 `ContextWrapper` 重定向 SQLite 和配对状态。测试目录与机主日常 Chronicle 数据分离；此轮装置测试未读取机主正式库全部内容。示例命令如下，`lab` 使用测试专用的 16 位小写十六进制标识。配对测试在终端额外输入临时地址、端口、证书指纹及一次性配对码，仅保留测试结论。

```powershell
adb install --no-incremental -r <同签名 Instrumentation APK>
adb shell am instrument --user 0 -w com.chronicle.knowledge.test/com.chronicle.knowledge.LibraryCheck
adb shell am instrument --user 0 -w -e lab <合成测试目录标识> -e lanCase unchanged com.chronicle.knowledge.test/com.chronicle.knowledge.LibraryCheck
```

这些是原生层实测，覆盖真实 TLS、SQLite 读写和故障恢复。此前桌面 Edge 测试使用模拟桥覆盖草稿提示、同步入口和字节显示。后续手机前台测试走了实际 WebView、JavaScript Bridge 和原生层，验证首次与重复同步、正文更新、图片新增及复用与删除、离线阅读、非空库保护、错误指纹、撤销与重新配对。用户还验证了草稿离开提示、取消后内容保留，以及从时间轴打开合成跨纪元作品。断线和强停恢复以原生实测为验收依据。

下表是实机 HTTP 请求体和响应体流量，不含握手和头。暂存为校验后、切换前的 SQLite 主文件大小，不含 WAL 峰值、旧副本和系统缓存。合成首库有一张小图，新增图约 1 MiB。每次校验 SQLite 完整性及外键。

| 场景 | 请求体 B | 响应体 B | 暂存主文件 B | 耗时 ms |
| --- | ---: | ---: | ---: | ---: |
| 首次 | 78 | 1,734 | 196,608 | 262 |
| 无变化 | 140 | 156 | 0 | 48 |
| 只改正文 | 140 | 1,651 | 196,608 | 263 |
| 新增一图 | 140 | 1,051,223 | 1,245,184 | 403 |
| 重复引用同图 | 140 | 1,754 | 1,245,184 | 250 |
| 删除图片 | 140 | 1,619 | 196,608 | 230 |
| 切换前强停后的重试 | 140 | 1,623 | 196,608 | 293 |
| 服务中止并重启后的重试 | 140 | 1,625 | 196,608 | 503 |

正确证书配对、错误证书、实际过期配对码、撤销设备、未同步合成知识和有本地修改的副本均按预期处理。切换前仅强停 Chronicle，重启读到旧副本，重试后读到新版。下载过程中在手机收到摘要后关闭 Windows 测试服务，手机保留旧副本，服务停止期间仍可读，恢复服务后重试成功。设备 Wi-Fi 开关未改动。实机核对 11 部作品、1 条知识、2 个标签、跨纪元标注、作品笔记和图片以及专题引用。原生测试曾因 `Files.writeString` 在此设备运行时缺失而崩溃，改用 `Files.write` 并重新覆盖安装测试 APK 后通过。候选主 APK 没有这处测试代码。

以上为 alpha.3 的历史验收记录。当前写入能力与确认条件见本文开头。

### Android 暂存空间实测

机主用户下的独立 `com.chronicle.knowledge.diskqa` 测试包通过家庭 Wi-Fi 首次同步合成库。测试包复用生产同步与 SQLite 代码，在事务结束前后和 checkpoint 后读取暂存主文件、WAL、SHM 及回滚日志的逻辑大小。三个测量点的合计分别为 247,016 B、407,696 B 和 196,608 B。最高观测值出现在事务提交后、checkpoint 前，其中主文件 4,096 B、WAL 370,832 B、SHM 32,768 B。该值排除旧库及文件系统块分配开销，未覆盖大图场景的暂存峰值。

该次同步请求体 78 B、响应体 1,687 B、耗时 402 ms。同步后原生读取核对了 11 部作品、1 条知识、2 个标签、1 张图片和 1 条专题引用。测量在独立应用进程内运行，未使用原 Chronicle 或界面测试版的数据目录。

## 同进程 LAN 写入

alpha.4 单独通过 Issue #25 验收。先按上文生成合成库和 IP SAN 证书。合成库文件名使用 `chronicle.sqlite`，资料目录仅放此测试库和 SQLite 自身的运行日志。配置和密钥使用另一个私有目录。LAN JSON 使用上文的 `address`、`prefix`、`port`、`state`、`certificate`、`key`，并增加 `migrationBackup`，指向全新独立的预迁移备份文件。桌面权威文件由 `CHRONICLE_DATA_DIR` 决定。LAN 启动使用以下命令，替换为测试目录和配置。

```powershell
$env:CHRONICLE_MODE = 'formal'
$env:CHRONICLE_DATA_DIR = 'C:/path/to/synthetic-data'
$env:CHRONICLE_LAN_CONFIG = 'C:/path/to/private-qa/config.json'
node server.mjs
```

在服务终端输入 `pair`、`devices`、`revoke <id>` 或 `quit`。同进程 LAN 和桌面使用各自的 HTTPS 和 loopback HTTP 端口。旧的 `node sync/server.mjs` 入口仍可提供只读下载。Android 先下载有标签的副本，再在知识库新增原稿。连接页的「提交并同步」尝试上传和刷新副本。「仅下载快照」只刷新副本。结果未确认项锁定原稿，标签失效项可重新选标签后保存。普通 SQLite 导出不含 Outbox，原稿 ZIP 通过独立菜单导出。

正式库备份由 `node scripts/personal-library.mjs backup formal <资料目录> <新备份文件>` 导出。恢复要求先停止权威服务，恢复现有库时额外指定新文件存放恢复前副本。恢复后写同步状态持久暂停；核对旧、新库回执及手机原稿，处理所有结果未知项。确认后停止权威进程，运行 `node scripts/personal-library.mjs resume-sync-after-review formal <资料目录> <库ID>`，再显式启动局域网监听。 [alpha.4 设计与回退限制](LAN_SYNC_ALPHA4_DESIGN.md)

### 大图暂存与磁盘不足复现

在 Windows 准备 Node.js 24、PowerShell 7、OpenSSL 和 `android/build.ps1` 所需的 Android SDK、JDK，运行 `npm ci`。连接一台已授权 USB 调试的手机，电脑和手机保持在同一家庭 Wi-Fi。传入 Windows 物理 WLAN 的私网 IPv4 和子网前缀。若 OpenSSL 不在 PATH，可用 `CHRONICLE_QA_OPENSSL` 指定可执行文件。

```powershell
Get-NetIPAddress -InterfaceAlias WLAN -AddressFamily IPv4
& "$env:ANDROID_HOME/platform-tools/adb.exe" -d get-state
node sync/android-space-qa.mjs 192.168.1.20 24
```

脚本构建并用临时密钥签署自测包 `com.chronicle.knowledge.spaceqa`，启动只接受所选私网子网连接的临时 HTTPS 服务，生成库和两张随机像素 PNG，并用 USB ADB 驱动设备。部分手机会弹出一次 USB 安装确认，显示「Chronicle Space QA」。脚本的 JSON 报告含每个采样点的主文件、WAL、SHM 和回滚日志。普通退出和脚本内异常都会进入清理，停止服务并卸载本轮独立包，移除测试区、临时 APK 和密钥。若脚本被外部强停，先确认进程及其监听已退出，再按包名卸载该测试包，并核对系统临时目录中的本轮 `chronicle-space-qa-*` 路径后清理。

2026-12-02 在 Android 16 实测，两个 PNG 各 5,763,023 B。下表字段为主文件 / WAL / SHM 的逻辑字节数，回滚日志均为 0。原独立库与活动副本分开计入，各采样点只统计所列的 SQLite 文件，无文件系统块分配、系统缓存或未采样时刻的数据。

| 场景与采样点 | 暂存 | 活动旧库或切换后的新库 | 保留副本 | 原独立库另计 | 合计 B |
| --- | ---: | ---: | ---: | ---: | ---: |
| 首次，事务提交后、显式 checkpoint 前 | 5,967,872 / 6,184,152 / 32,768 | 4,096 / 210,152 / 32,768 | 0 | 0 | 12,431,808 |
| 首次，切换完成 | 0 | 5,967,872 / 0 / 0 | 0 | 196,608 | 6,164,480 |
| 新增第二图，事务提交后、显式 checkpoint 前 | 11,743,232 / 11,993,352 / 32,768 | 5,967,872 / 0 / 0 | 0 | 196,608 | 29,933,832 |
| 新增第二图，显式 checkpoint 后 | 11,743,232 / 0 / 0 | 5,967,872 / 0 / 0 | 0 | 196,608 | 17,907,712 |
| 新增第二图，切换完成 | 0 | 11,743,232 / 0 / 0 | 5,967,872 / 0 / 0 | 196,608 | 17,907,712 |
| 仅改正文，开始前 | 0 | 11,743,232 / 0 / 0 | 5,967,872 / 0 / 0 | 196,608 | 17,907,712 |
| 仅改正文，事务提交后、显式 checkpoint 前 | 11,743,232 / 11,993,352 / 32,768 | 11,743,232 / 0 / 0 | 0 | 196,608 | 35,709,192 |
| 仅改正文，切换完成 | 0 | 11,743,232 / 0 / 0 | 11,743,232 / 0 / 0 | 196,608 | 23,683,072 |

首次、加图后的成功重试和仅改正文的请求体／响应体／耗时依次为 78／5,764,812 B／618 ms，140／5,764,834 B／644 ms，140／1,816 B／421 ms。仅改正文时复用了两张本地大图，完整重建仍需要写入两张图。最高采样暂存为 23,769,352 B，计入活动副本与原独立库后为 35,709,192 B。

- 空间预检查在压缩结构校验、旧保留槽清理之后，创建暂存库及获取图片之前执行。按两倍的未压缩结构和全部图片声明字节和，再加 4 MiB 估算所需空间，读取实际数据库目录的可用空间。计入已在本地的图片，因为仍要写进新库。活动副本和原独立库已占用的空间体现在可用空间中。无变化同步跳过暂存预检查。估算没有预留磁盘块，实际 SQLite 开销和并发写盘仍可能改变结果。 [SQLite WAL 与 checkpoint](https://www.sqlite.org/wal.html)
- 低可用量注入返回 1 B，验证在建立暂存库前拒绝。暂存写入注入在 SQLite 事务中为单个暂存库设置 1 MiB 上限，触发原生 `SQLiteFullException`。修复手动回滚异常掩盖原始写满错误，页面可提示释放空间后重试。切换注入在打开原子指针临时文件后、写入前抛出模拟 ENOSPC 的 I/O 异常，验证原子写撤销、旧指针及其内容仍可重开。
- 三条故障路径均验证旧知识仍可读、SQLite 完整性与外键通过、候选主文件与指针临时文件清除，随后同一快照成功重试。设备文件系统真实耗尽、块级峰值和其他 Android 设备的表现未实测。上一轮正式包内的私有 Instrumentation 缓存无法通过非调试包的 ADB 核对，未对该包清理数据。
