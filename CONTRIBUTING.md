# 贡献指南

感谢你对 dsh-shared-memory 项目的关注！我们欢迎各种形式的贡献。

## 📋 目录

- [行为准则](#行为准则)
- [如何贡献](#如何贡献)
- [开发流程](#开发流程)
- [代码规范](#代码规范)
- [提交规范](#提交规范)
- [测试要求](#测试要求)
- [文档要求](#文档要求)

## 行为准则

参与本项目即表示你同意遵守我们的 [行为准则](./CODE_OF_CONDUCT.md)。

## 如何贡献

### 报告 Bug

1. 在 [Issues](https://github.com/dieWehmut/dsh-shared-memory/issues) 中搜索是否已有相同问题
2. 如果没有，创建新 Issue 并使用 Bug 报告模板
3. 提供详细的环境信息、复现步骤和错误日志

### 建议新功能

1. 在 Issues 中搜索是否已有相同建议
2. 创建新 Issue 并使用功能请求模板
3. 详细描述功能用途和使用场景

### 提交代码

1. Fork 本仓库
2. 创建特性分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送到分支 (`git push origin feature/AmazingFeature`)
5. 创建 Pull Request

## 开发流程

### 环境准备

```bash
# 克隆你的 fork
git clone https://github.com/YOUR_USERNAME/dsh-shared-memory.git
cd dsh-shared-memory

# 添加上游仓库
git remote add upstream https://github.com/dieWehmut/dsh-shared-memory.git

# 安装依赖（无外部依赖，仅验证）
npm test
```

### 开发工作流

1. 从 `main` 分支创建新分支
2. 编写代码和测试
3. 运行测试确保通过
4. 提交代码并推送
5. 创建 Pull Request

## 代码规范

### JavaScript 风格

- 使用 ES2022+ 语法
- 使用 ESM 模块系统
- 优先使用 `const`，必要时使用 `let`
- 使用 async/await 而非 Promise 链
- 添加 JSDoc 注释

### 命名规范

- 文件名：小写字母，连字符分隔 (`sync-engine.mjs`)
- 类名：大驼峰 (`SyncEngine`)
- 函数/变量：小驼峰 (`loadConfig`)
- 常量：全大写，下划线分隔 (`MAX_RETRY_COUNT`)

### 错误处理

```javascript
// 使用自定义错误类
import { SharedMemoryError } from './errors.mjs';

throw new SharedMemoryError('CONFIG_ERROR', '配置无效', {
  field: 'sharedRoot',
  value: config.sharedRoot
});
```

## 提交规范

使用 [Conventional Commits](https://www.conventionalcommits.org/) 规范：

```
<type>(<scope>): <subject>

<body>

<footer>
```

### Type 类型

- `feat`: 新功能
- `fix`: Bug 修复
- `docs`: 文档更新
- `style`: 代码格式（不影响代码运行）
- `refactor`: 重构
- `test`: 测试相关
- `chore`: 构建/工具相关

### 示例

```
feat(sync): 添加增量同步功能

实现基于文件哈希的增量同步，减少网络传输量。

Closes #123
```

## 测试要求

### 单元测试

- 新功能必须包含单元测试
- 测试覆盖率不低于 80%
- 使用 `node:test` 框架

```javascript
import { test } from 'node:test';
import assert from 'node:assert';

test('loadConfig should validate required fields', async () => {
  await assert.rejects(
    () => loadConfig({ sharedRoot: null }),
    { code: 'CONFIG_ERROR' }
  );
});
```

### 运行测试

```bash
# 运行所有测试
npm test

# 运行测试并查看覆盖率
npm run test:coverage

# 运行特定测试文件
node --test tests/unit/config.test.mjs
```

## 文档要求

### 代码注释

- 公共 API 必须有 JSDoc 注释
- 复杂逻辑需要行内注释
- 使用中文注释，英文术语保留

### README 更新

- 新功能需要在 README 中说明
- 配置变更需要更新配置表格
- API 变更需要更新 API 文档

### CHANGELOG 更新

- 所有显著变更需要记录在 CHANGELOG.md
- 遵循 [Keep a Changelog](https://keepachangelog.com/) 格式

## Pull Request 流程

1. **标题**: 清晰描述变更内容
2. **描述**: 详细说明变更原因和影响
3. **测试**: 提供测试步骤和结果
4. **截图**: 如有 UI 变更，提供截图
5. **关联 Issue**: 使用 `Closes #123` 关联相关 Issue

### PR 检查清单

- [ ] 代码遵循项目规范
- [ ] 所有测试通过
- [ ] 新增功能有测试覆盖
- [ ] 文档已更新
- [ ] CHANGELOG 已更新
- [ ] 无合并冲突

## 获取帮助

- 查看 [文档](./README.md)
- 在 Issues 中提问
- 联系维护者

感谢你的贡献！🎉
