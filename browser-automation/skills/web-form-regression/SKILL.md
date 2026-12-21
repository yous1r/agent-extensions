---
name: web-form-regression
description: 执行 Web 表单填写与交互回归测试：通过 @eN 快照定位元素、批量填表提交并核验页面与接口状态，严禁对结果未知的操作盲目重提。
---

# Web 表单与交互回归流程

当需要回归验证登录表单、配置提交、搜索筛选或弹窗保存等交互流程时，按以下步骤执行：

1. **打开页面并获取快照**：先调用 `browser_navigate` 打开目标页，再调用 `browser_snapshot` 获取最新 `@eN` 引用。
   - `@eN` 为会话内单调递增编号，页面跳转、切换标签或重新快照后旧引用立即失效；遇失效提示必须先重调 `browser_snapshot`，不要凭猜测替换元素。
2. **批量填表与提交**：
   - 多字段表单优先调用 `browser_fill_and_submit({ fields, submitRef })`；
   - 复杂分步交互使用 `browser_fill`、`browser_click`、`browser_press` 与 `browser_wait` 组合。
3. **取消与超时安全纪律**：
   - 若点击或提交期间发生取消或超时且结果不确定，**严禁自动重复提交**；
   - 必须先调用 `browser_snapshot`、`browser_network` 或 `browser_eval`（结构化查询）核验业务状态。
4. **核验结果与异常留证**：
   - 检查提交后的 URL、成功提示文本、新增 Console error 与业务网络请求状态码；
   - 若断言失败，调用 `browser_screenshot` 保存本地工件（默认不直接将图片发给模型）并报告失败位置与原因。
