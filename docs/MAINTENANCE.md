# Chronicle 日常维护

## 启动、使用与关闭

- 电脑单独使用时，双击便携目录的 `Start-Chronicle.bat`。需要手机同步时，用当前安装目录的 `Start-LAN-Chronicle.cmd` 启动，同一份库只开一个实例。当前 LAN 启动器会在服务就绪后打开浏览器。也可访问 `http://127.0.0.1:4173/`。LAN 窗口输入 `quit` 停止，普通便携服务用 `Stop-Chronicle.bat` 停止。退出浏览器不等于停服。
- 手机与电脑在同一家庭网络时，点任一一级页面顶部的「同步」。已配对时会提交手机对知识、随记及其标签的修改，核对回执并检查电脑是否有新版副本；待提交数为零也可拉取。同步失败先看提示，再查电脑是否运行、两端 Wi-Fi、监听 IP 和端口。已配对但暂时连不上时，保留配对和本地资料，恢复连接后重试。
- 出门可阅读上次的副本、搜索和录入新知识。手机新稿及附件留在本地 Outbox，等待手动同步。已同步的知识、随记和各自的标签都可离线编辑。作品和作品笔记在手机上只读。回执未知代表电脑可能已经写入，保留原操作并重试查询，避免重复录入。

## 手机知识库

- 在知识详情点「编辑」，可修改标题、正文、图片和顶部标签。点「筛选 → 管理标签」新建、改名、移动或删除标签。删除会提升直属子标签，原直接归类改为上级，顶级删除则移除该归类。若提示标签操作被拒绝，请核对操作列表和当前标签树，清除失败操作后重新处理。
- 已同步知识点「删除」会显示关联和专题引用数量，确认后排队。专题中的引用位置保留。同步前可撤销。已有手机修改时，先保存同步或明确放弃修改，再决定是否删除原条目。
- 编辑冲突时进入「编辑 → 查看电脑端版本」，核对当前已下载副本中的标题、标签、正文和图片，确认后保存。仅提交手机修改的字段。电脑又有变更时会再次拒绝。若电脑条目已删除，手机稿会保留，可先导出待提交原稿 ZIP。过期删除需撤销后重新核对。
- 先升级电脑端，再提交知识修改。若提示电脑端不支持，请保留手机原稿，升级后重试。仅下载副本不会自动提交手机操作。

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

## 随记与版本升级

跨层操作、回执和冲突约定见 [Android 资料契约](ANDROID_BRIDGE.md)。

- 先备份 Windows 权威库和手机待提交原稿，再升级两端。新版桌面和独立 Android 本地库将 SQLite schema 1–3 升级至 4，保留原作品、知识、专题、标签和图片。随记使用独立的条目、标签、标签关系和图片授权表。图片 BLOB 仍按 SHA-256 共用。
- LAN 使用协议 2 和 schema 4。旧客户端的配对、下载与上传请求会被拒绝。新版 Android 保留旧只读副本和原 Outbox，首次从新版桌面同步后即可使用随记。同一个权威库原有的设备授权和知识上传回执会保留。
- 随记日期可补录，列表按随记日期倒序，同日按条目 ID 固定排序。Android 可离线新增、编辑、删除随记及管理随记标签。重新连接后用「同步」上传并更新副本；电脑有更新时原稿仍保留，遇到冲突请点「查看电脑端版本」，核对标题、日期、标签路径、正文和图片。确认覆盖并保存后，下次同步会按所见修订提交手机稿（含手机标签）。若电脑再次修改，需重新核对。若电脑已删除该条，手机稿仍保留，无法确认覆盖。
- 完整 SQLite 备份包含已保存的随记、标签和图片。Android 同步副本的待处理操作仍须通过「导出待提交原稿 ZIP」单独备份。回退旧程序应使用升级前的独立快照，新版库应保留以便访问升级后记录。

## 备份、恢复及换电脑

1. 先核对所有手机待同步项。可连接原电脑时，先同步并确认对象、附件和回执，再做桌面 SQLite 快照。手机菜单的 SQLite 导出只含当前资料库或副本；另用「导出待提交原稿 ZIP」保存未完成记录、图片及回执。原稿包可人工核对，不能当作可自动恢复的 SQLite 库，也不要将未知回执的稿件作为新操作重录。这些备份含私密内容，应保管在用户控制的存储中。
2. 桌面使用支持 WAL 的备份命令，恢复前停止整个桌面及 LAN 服务。下面从安装根运行，源码环境也可以用 `node scripts/personal-library.mjs`。根目录没有备份文件夹时先创建。文件名应独立，不覆盖以前的快照。恢复到已有库时必须另外提供恢复前备份文件；恢复到新电脑时目标必须是空目录，省略最后一个参数。

   ```powershell
   .\runtime\node.exe .\app\scripts\personal-library.mjs backup formal .\data .\Backups\snapshot.sqlite
   .\runtime\node.exe .\app\scripts\personal-library.mjs restore formal .\data .\Backups\snapshot.sqlite .\Backups\before-restore.sqlite
   ```

3. 同一路径通过受支持的恢复流程会保留权威 Library ID，恢复后写同步暂停。LAN 启动时可验证并重新绑定恢复后的文件身份。换电脑或路径变化时，旧授权文件绑定原库路径和文件身份，不能直接移来使用；将它留作私下备份，在新 LAN 配置中指定全新的授权状态文件。服务从已恢复的库读取原 Library ID 再建立授权，手机经核对后重新配对。严禁为绕过绑定手工改 Library ID 或随意替换正在使用的库文件。如果只剩 schema 2 备份且原权威库已丢失，先停止迁移并核对原库身份及待处理稿，不能假设新库能找回旧回执。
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
