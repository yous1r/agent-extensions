import { transfer } from './bridge.js';

const status = document.querySelector('[role=status]');
try {
  status.textContent = await transfer(chrome);
} catch {
  status.textContent = '查询未完成。请核对登录、站点权限和预览是否仍打开，再手动重试。';
}
