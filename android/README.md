# Chronicle Android 10.0.0-alpha.1

从桌面稳定标签 `v9.2.0` 分支开发。候选知识库可在 Android 15（API 35）及以上运行。推荐更新系统 WebView。支持知识增删改、标题与正文搜索、层级标签、Tiptap 富文本、系统图片选择和 SQLite 备份。个人资料仅写入应用私有 SQLite，程序无网络权限。作品、专题、个人／历史时空及同步留待后续。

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

- 固定 applicationId `com.chronicle.knowledge`，版本 `10.0.0-alpha.1`，versionCode `1000001`。后续每个交付包递增 `android/version.json` 的 versionCode。从 alpha 到正式旁载版沿用同一应用 ID 和同一签名。
- 本首包使用专用 PKCS12 签名密钥。签名库保存在仓库外专用目录，口令使用 Windows 当前账号 DPAPI 封装。持续升级前由维护者备份签名库和可恢复口令到受控保管库。未来如上架应用商店，需要先确定继续使用兼容的应用签名证书或提供明确迁移方案。换签名会影响覆盖升级，保留 APK 和可读备份。
- 首包证书 SHA-256 为 `a6ec7688302e3a3e99a2237f40e055db9426d4cae2fe0aa8bbefcb462b50d2b7`。仓库公开，测试 APK 留在本地。使用 USB 或获授权的私有渠道传给测试者，同时交付 SHA-256。
- `android/build.ps1` 从环境变量读取口令并传给签名工具。私钥、口令、SDK 本机配置、合成库与 APK 产物不提交到 Git。

## 手机验收步骤

以下是实机待跑项目。使用仅含合成内容的候选应用。

1. 核对 APK 文件和签名证书的 SHA-256。在 Android 15+ 安装候选。关闭 Wi-Fi 和移动数据，确保家中电脑和服务不可用。打开知识库应直接到达空列表，无登录、网络权限申请或历史地图资源。
2. 新建中文条目，设置可选标题，用粗体／列表格式。建立顶级和子级标签，在条目中选中子级。通过「图片」从系统文件选择器插入 PNG 或 JPEG。保存后应出现排版和图片。按标题或正文检索。
3. 编辑后按系统返回，先取消放弃并确认草稿仍在，再确认放弃且旧内容仍在。重新编辑并保存。应用设置中强制停止后重开，检查文字、标签和插图。删除另一条临时知识，核对列表和搜索。
4. 点击「备份」，在文件选择器保存到本机下载目录，传出合成 SQLite 文件。将文件恢复到桌面 V9.2 源码 checkout 之外的空目录，复核格式、内容与附件哈希。

```powershell
New-Item -ItemType Directory -Path ./isolated-android-restore
node scripts/personal-library.mjs restore formal ./isolated-android-restore <合成快照绝对路径>
```

5. 有签名相同且 versionCode 更高的下一包时，用 `adb install -r <同签名更新APK>` 或手机直接覆盖安装。保持应用和资料不卸载、不清空，重新检查两条合成记录、层级标签和图片。无后续包时可先用同一候选 `adb install -r` 验证重装保留。
6. 有测试机连接时可运行原生事务、附件授权、快照及重开检查。测试报告只记录结果和环境。

```powershell
adb install -r <候选APK>
adb install -r <Instrumentation APK>
adb shell am instrument -w com.chronicle.knowledge.test/com.chronicle.knowledge.LibraryCheck
```

强制结束应用前应先保存。进程被杀死时未提交草稿不会自动恢复。备份可在桌面隔离库校验恢复，首版手机仅提供导出 SQLite 快照。
