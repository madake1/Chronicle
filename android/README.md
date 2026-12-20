# Chronicle Android V10.1

需要 Android 15（API 35）或更新版本。首页为作品库，底栏可切换时间轴、知识库和随记。独立本地库可编辑知识、随记及其标签，作品与笔记只读。导入桌面备份用于独立阅读和本机记录，首次配对同步要求空库，不能合并非空独立库。

配对副本支持离线增删改作品、富文本图片笔记、知识与随记。编辑作品可选择关联知识。知识和随记各有独立标签树，从「筛选 → 管理标签」进入。编辑页的标签弹窗只选择已有标签。专题与时空标注在电脑编辑。手机保存先写入 Outbox，联网后手动「提交并同步」或「仅下载快照」。遇到冲突先查看已下载的电脑版本，确认后才能覆盖相应修改。删除冲突需撤销后重核。关联对象尚待提交时先同步。电脑条目已删除时保留手机原稿。

先导出待提交原稿 ZIP，另做电脑 SQLite 备份。先升级电脑并核对库身份，再覆盖升级手机。手机 SQLite 导出不含待提交队列，原稿 ZIP 仅供人工恢复。详见 [升级与 LAN 维护](../docs/MAINTENANCE.md#随记与版本升级) 和 [操作契约](../docs/ANDROID_BRIDGE.md)。

## 构建

Windows 开发环境使用 JDK 17、Node.js 24、Android SDK Platform 35、Build Tools 36.0.0。将 `JAVA_HOME` 和 `ANDROID_HOME` 指向这些工具的安装目录。从仓库根在 PowerShell 7 运行。

```powershell
npm ci
npm test
# 从个人凭据存储向当前终端注入 CHRONICLE_ANDROID_SIGNING_PASSWORD
./android/build.ps1 -Keystore <专用 PKCS12 密钥库路径>
./android/build.ps1 -Keystore <专用 PKCS12 密钥库路径> -Instrumentation
```

构建用 esbuild 打包共享编辑器、Schema 与本地 CSS，用 javac、d8、aapt2、zipalign 和 apksigner 打包签名。输出位于 `android/build/`，APK 同目录有 SHA-256 文件，APK 内的 `assets/build-info.json` 记录源码提交与版本。命令行用 SDK 的 `apksigner verify --print-certs <APK>` 校验证书。正式候选从干净提交构建。原生测试包单独构建、单独安装，仅使用随机命名的合成库。

## 签名、版本和交付

- 固定 applicationId `com.chronicle.knowledge`，当前 Android 版本 `10.1.1`，versionCode `1000025`。后续交付继续递增，保持同一包名和签名。
- 本首包使用专用 PKCS12 签名密钥。签名库保存在仓库外专用目录，口令使用 Windows 当前账号 DPAPI 封装。持续升级前由维护者备份签名库和可恢复口令到受控保管库。未来如上架应用商店，需要先确定继续使用兼容的应用签名证书或提供明确迁移方案。换签名会影响覆盖升级，保留 APK 和可读备份。
- 原证书 SHA-256 为 `a6ec7688302e3a3e99a2237f40e055db9426d4cae2fe0aa8bbefcb462b50d2b7`。安装前比对已安装包与候选包的证书和版本码。
- `android/build.ps1` 从环境变量读取口令并传给签名工具。私钥、口令、SDK 本机配置、合成库与 APK 产物不提交到 Git。

## 导入桌面资料和手机验收

- 通过新版桌面受支持的 SQLite 备份命令生成正式库快照。Android 导入接受当前格式（库 schema 4、正文格式 2）的正式 SQLite 快照。活动库的主文件不能代替备份。
- 手机右上角菜单选择「导入桌面备份」。快照先落入临时文件，校验通过后确认导入。手机库必须为空。已有知识、标签、作品、专题或其他资料时会拒绝，覆盖安装保留已保存资料。日常设备上的验收使用机主用户内的独立测试构建或应用层测试目录。手机编辑保留在本机。
- 导入后可在同一菜单导出 SQLite 快照。使用桌面隔离目录执行恢复。强制结束应用前请保存，未提交草稿不会自动恢复。

以下为手机回归验收步骤，请使用合成数据。生成当前 schema 的合成快照：

```powershell
node android/synthetic-snapshot.mjs "$env:TEMP/chronicle-alpha2-synthetic.sqlite"
```

1. 在专用隔离设备上先用旧版保存合成知识，再用 `adb install -r <候选APK>` 覆盖升级。确认旧资料可读、非空库拒绝导入。
2. 在独立空库用系统文件选择器先选损坏文件，再选合成快照。损坏文件应被拒绝；有效快照导入前可取消。确认导入后保持电脑测试服务离线，进入作品库、时间轴和知识库。核对长标题、作品笔记图片、知识标签和双向跳转。
3. 竖屏在时间轴上左右拖动、缩放、展开同年聚合并点击卡片。核对公元前／后、跨纪元和年代未知。切换返回后检查列表筛选和位置。
4. 打开知识详情后编辑，测试图片选择、键盘与保存按钮。尝试用底栏或系统返回离开未保存草稿，再保存并强制停止、重开，确认可读。
5. 从菜单导出合成库备份。在电脑恢复到空目录，核对作品、笔记与附件、知识与标签以及专题引用。以下步骤仅适用于独立测试设备。

```powershell
New-Item -ItemType Directory -Path ./isolated-android-restore
node scripts/personal-library.mjs restore formal ./isolated-android-restore <合成快照绝对路径>
adb install -r <候选APK>
adb install -r <Instrumentation APK>
adb shell am instrument -w com.chronicle.knowledge.test/com.chronicle.knowledge.LibraryCheck
```

作品、知识和随记的 Android 原生、独立库 WebView 和配对副本 WebView 冲突核对与 LAN 回归可在隔离测试包中运行。使用可从测试设备访问的私有 IPv4 与子网前缀。设置 `ANDROID_SERIAL` 可指定测试模拟器或设备。测试包保留在设备上。重复覆盖安装时，用 `CHRONICLE_QA_KEYSTORE` 指向同一份专用测试签名库，并注入 `CHRONICLE_ANDROID_SIGNING_PASSWORD`。首次调试即使用同一份测试签名库可在以后重复运行。

```powershell
node sync/android-space-qa.mjs <IPv4> <前缀> --works
node sync/android-space-qa.mjs <IPv4> <前缀> --journal
node sync/android-space-qa.mjs <IPv4> <前缀> --knowledge
node sync/android-space-qa.mjs <IPv4> <前缀> --alpha4
```
