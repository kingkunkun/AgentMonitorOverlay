# AMO Studio iOS 改动说明

改动说明写成 `changes/` 里的小文件（见 `changes/README.md`），不直接写在这里；每次 `npm run release -- ios` 把它们并成这一版的一节，传到 TestFlight。共用的代码（`mobile/shared`）跟 Android 版一样，Android 的改动说明在 `mobile/CHANGELOG.md`。

## 下一版

- 手机应用图标换为蜡笔小新头像。

- 登录成功后默认在手机上记住服务器地址、账号和加密后的密码，再次登录时自动填入。

- 聊天草稿可译成英文并撤销，消息可选段中英互译；使用配对电脑上设置的 GPT 翻译模型。

- 第一个 iOS 版，只在 TestFlight 内部测试里装：跟 Android 版同一套界面和功能（登录、连电脑、看任务和会话、对话、审批、提问、停止、看文件）。
- 跟 Android 版不一样的地方：设置里没有「检查更新」，更新由 TestFlight 推送；登录凭据用钥匙串里的密钥加密，只在这台手机上能解开。
