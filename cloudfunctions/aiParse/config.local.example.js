/**
 * 云函数本地密钥配置 —— 模板文件
 *
 * 用法：复制本文件为同目录下的 config.local.js 再填写内容。
 *   config.local.js 已被 .gitignore 忽略，**不会被提交**，密钥不会进仓库。
 *
 * 为什么需要这个文件：
 *   云函数的环境变量只能在【云开发控制台】里手动配置，命令行部署不会带上。
 *   为了让「部署一次就能跑」，可以把密钥放在云函数自己的目录里——它只随云函数
 *   上传到腾讯云，小程序前端拿不到（前端包只包含 pages / utils / services / config.js）。
 *
 * 优先级：环境变量 > config.local.js。
 *   所以更推荐的做法是在【云开发控制台 → 云函数 → aiParse → 配置 → 环境变量】
 *   里配置下面几项，这样换密钥/换模型不用重新部署代码。
 *
 * 三项的含义：
 *   LLM_API_KEY  —— 大模型服务商的 API Key（必填，否则 aiParse 自检会报未配置）
 *   LLM_BASE_URL —— OpenAI 兼容接口的 base URL（下面给的是示例服务商）
 *   LLM_MODEL    —— 模型名。留空时由云函数内部决定默认值
 */
module.exports = {
  LLM_API_KEY: 'sk-your-api-key-here',
  LLM_BASE_URL: 'https://llmapi.paratera.com/v1',
  LLM_MODEL: ''
};
