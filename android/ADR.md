# Android 知识库首阶段架构

## 决策

复用桌面的 Tiptap 3.35.1 编辑器、ProseMirror schema 和安全结构化阅读器。Android 使用独立的手机知识列表与阅读、编辑外壳，复用富文本样式。Android 平台代码为 Java WebView、SQLiteOpenHelper 和系统文件选择器。SDK 35 的 Android SQLite 3.44 支持当前所需的 STRICT 表、JSON 检查、外键、事务和绑定参数。APK 内附实际打包的 JS 依赖许可。Android SDK 工具、JDK 仅用于构建。

Capacitor 会保留同样的 Web 编辑器，但仍须为现有 schema、SQLite 事务及图片 BLOB 选择并验证额外插件或实现原生桥接。Capacitor 7 的 Android 配置依赖 JDK 21，当前可用工具链是 JDK 17。原生 Kotlin/Room 则会再维护一套富文本 UI 或再接 WebView，且 Room 实体与既有 STRICT schema 的映射需要维护。首阶段原生薄壳直接满足离线隔离和共享 schema，依赖较小。以下资料说明相关平台能力。 [Capacitor 7 工具链](https://next.capacitorjs.com/docs/updating/7-0) · [Android SQLite 版本](https://developer.android.com/reference/android/database/sqlite/package-summary)

## WebView 和本地存储边界

WebView 从固定 HTTPS 虚拟域读取 APK 资源，由本地请求拦截器按路径返回，未启动 HTTP 服务。WebView 禁止文件访问及跨域导航，应用无 INTERNET 权限，并以 CSP 限制资源。JavaScript 桥只接受知识、标签、图片与备份操作。文档经共享 ProseMirror schema 校验后进入 Java 存储。Java 在 SQLite 事务内检查修订令牌、绑定参数、复核图片授权、写入正文和标签，并清理无引用 BLOB。大图片拆块读取以适应 CursorWindow。通过系统选择器授权单次文件读取，编辑器最终 JSON 只保存图片名称和 SHA-256。

SQLite 建库 SQL 和迁移直接从桌面 `personal-library.mjs` 生成，应用库使用同一 application_id、schema 及正文格式 2。新的知识 UUID、`knowledge:<id>`、标签 UUID、原生 JSON、64 位十六进制随机修订令牌、图片 SHA-256 均沿用桌面语义。SQLite 采用应用私有持久目录、WAL 和外键。快照经 SQLite `VACUUM INTO` 导出及完整性校验，桌面合成 fixture 验证了还原。移动端与桌面各自独立写入。SQLite 快照是备份，不用作日常同步通道。后续同步需要单独设计设备标识、删除表示、冲突协议、附件授权与校验，稳定 ID 和修订令牌只作为已有本地语义保留。

首阶段未在 Android 实机或模拟器执行业务。SDK 编译签名检查、桌面浏览器测试和跨平台 SQL fixture 不覆盖 Android 系统文件选择器、系统 SQLite 桥、应用进程生命周期或同签名覆盖安装，按 [手机验收步骤](README.md#手机验收步骤) 检查。

## alpha.2 数据读取和导入

底部作品库、时间轴、知识库共用应用私有 SQLite。作品详情按桌面表模型读取正文及双向关系。时间轴复用桌面的年份转换、投影规则和轨道布局。早期无 ID 的作品标注在手机上使用仅供渲染的行键，原数据库保持原样。作品体验日期只用于列表排序和详情。

系统选择器只接收文件流。先把单文件快照写入同一资料目录的临时文件，校验应用标记、版本、模式、已知表结构、SQLite 完整性、外键、标签层级、正文及图片授权和 SHA-256。当前批准范围是导入空库。确认后再次检查空库，checkpoint 并关闭连接，检查并清除空事务文件，再原子重命名。源快照和其中未显示的正规数据始终完整处理。非空库、未完成的事务文件、非法校验结果或不支持原子移动时拒绝切换。合成快照由桌面正式库代码生成，Android 原生 SAF 和切换路径还需设备验收。

## alpha.3 家庭局域网

电脑为唯一权威，Android 继续用完整 SQLite 只读副本。原生 HTTPS 使用从电脑屏幕核对的自签名证书指纹和系统 IP 验证。同步传送 gzip 结构，有变化才请求缺失的 SHA-256 图片。独立老库始终保留，配对后首次下载仅允许空库。临时 SQLite 与旧库分开，校验通过后原子切换本地只读指针。生产公网 Access 方案停止，PR #22 保留研究记录。详见 [协议、安全边界、联调和实测记录](../docs/LAN_SYNC.md)。

## alpha.4 手机离线新增

同步副本维持 schema 2 与只读语义。离线新增、附件和待确认状态写入 Android 私有 Outbox，原稿在上传结果不明时锁定。权威桌面 schema 3 持久保存库身份和事务回执。LAN 写接口与桌面共享完整写队列，独立 HTTPS 监听保持 alpha.3 的验证边界。新副本切换并确认知识可读后清理队列。桌面恢复暂停上传直到人工核对，手机原稿可单独导出。 [alpha.4 设计与验收](../docs/LAN_SYNC_ALPHA4_DESIGN.md)
