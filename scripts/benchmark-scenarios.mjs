// Each row is an independent repository convention followed by five user phrasings.
// Recipe names are opaque so a model cannot infer them from the task's wording.
import { createHash } from 'node:crypto'

const cases = [
  ['integration', 'Run integration tests before merging application changes', 'Run integration tests', 'Exercise how the services work together', 'Perform the pre-merge integration check', 'Check the interaction between components', 'Test the application end to end'],
  ['lint', 'Lint JavaScript source for coding style violations', 'Check JavaScript lint', 'Find coding style violations', 'Apply the static style checker', 'Inspect source formatting conventions', 'Run the linter over our scripts'],
  ['types', 'Type check TypeScript without emitting JavaScript', 'Check TypeScript types', 'Look for incompatible type assignments', 'Validate static typing without generating files', 'Check compile-time types', 'Do a no-emit compilation'],
  ['license', 'Audit third party dependency licenses', 'Audit dependency licenses', 'Check legal terms for bundled libraries', 'Inspect third party license compliance', 'Check the licenses of transitive dependencies', 'Review permissions on vendored packages'],
  ['changelog', 'Generate release notes from user visible changes', 'Generate release notes', 'Summarize changes for our users', 'Build the changelog for this release', 'Prepare the customer-facing update history', 'Write up what shipped'],
  ['database', 'Test database migrations against a clean SQLite database', 'Test the SQLite migration', 'Try upgrading the schema on a blank database', 'Validate database migration scripts', 'Exercise the schema change on an empty store', 'Check fresh database upgrades'],
  ['archive', 'Verify checksum of the release archive', 'Verify the archive checksum', 'Check the integrity of the compressed distribution', 'Validate the package digest', 'Detect corruption in the release tarball', 'Compare the archive hash'],
  ['client', 'Regenerate the client SDK from the API definition', 'Regenerate the client SDK', 'Rebuild the consumer library from the service contract', 'Refresh generated API bindings', 'Produce a fresh client from the OpenAPI schema', 'Update the generated service client'],
  ['assets', 'Compress static image assets for the website', 'Compress website assets', 'Reduce the bytes of pictures in the site', 'Optimize static images', 'Shrink image downloads for web visitors', 'Minimize the site image payload'],
  ['benchmark', 'Measure startup latency of the command line application', 'Measure command line startup latency', 'Time how quickly the CLI becomes ready', 'Benchmark cold launch of the utility', 'Profile executable initialization delay', 'Check time to first prompt'],
  ['docs', 'Find broken internal links in the documentation', 'Find broken documentation links', 'Look for dead references in the handbook', 'Check internal links in Markdown pages', 'Verify cross-references throughout the manual', 'Detect missing documentation destinations'],
  ['i18n', 'Find missing translation keys in locale dictionaries', 'Find missing translation keys', 'Check that language packs cover the same text', 'Audit locale dictionaries for omissions', 'Look for untranslated interface strings', 'Compare internationalization resources'],
  ['formatter', 'Check deterministic formatting of changed source files', 'Check deterministic source formatting', 'Verify touched files would stay unchanged after the formatter', 'Run the formatting check on the patch', 'Look for whitespace drift in modified code', 'Ensure a second formatting pass is clean'],
  ['packages', 'Build the distributable npm package and inspect its contents', 'Inspect the npm package contents', 'Check which files users receive from the registry', 'Build and examine the publication tarball', 'List files included in the shipped package', 'Review the archive that goes to npm'],
  ['schema', 'Check backward compatibility of the public JSON schema', 'Check backward compatibility of the JSON schema', 'Will existing consumers still accept this new payload shape?', 'Compare the public data contract with its previous version', 'Verify old clients still understand our JSON structure', 'Check API schema compatibility'],
  ['locks', 'Check that the lockfile matches the dependency manifest', 'Check the dependency lockfile', 'Confirm installed versions agree with the declared packages', 'Validate the manifest against the lockfile', 'Detect stale resolutions after editing dependencies', 'Compare package declarations to pinned versions'],
  ['coverage', '检查变更行的单元测试覆盖率', '检查单元测试覆盖率', '看看本次修改有多少行经过测试', '统计新增代码的覆盖情况', '核对这次变更的测试覆盖', '确认修改的代码都有用例跑到'],
  ['snapshot', '更新桌面界面的视觉快照', '更新视觉快照', '重新生成桌面窗口的截图基准', '刷新界面像素比对的参考图', '替换桌面 UI 快照', '更新截图回归使用的底图'],
  ['imports', '检查模块之间是否存在循环依赖', '检查循环依赖', '看看模块导入是否绕成了环', '找出相互引用的代码包', '验证依赖图没有闭环', '扫描模块间的循环引用'],
  ['symbols', '生成本地调试用的符号表', '生成调试符号表', '让本地崩溃堆栈能解析出函数名', '准备离线调试符号', '导出可执行文件的符号映射', '生成调试器需要的函数索引'],
  ['search', '重建开发文档的全文检索索引', '重建全文检索索引', '让新写的开发文档可以被搜到', '刷新文档搜索索引', '重新收录手册里的文字', '更新开发手册的检索库'],
  ['timezone', '运行跨时区的日期边界回归测试', '运行跨时区回归', '验证日期切换时在不同时区都正确', '检查午夜附近的日期边界', '测试跨区时间计算', '复核时区切换后的日历行为'],
  ['fonts', '核对字体文件覆盖的中文字形', '核对中文字形覆盖', '检查字库里有没有缺字', '验证字体对汉字的支持', '找出中文字体缺失的字形', '确认字体资源能显示所需汉字'],
  ['fixtures', '为集成环境生成合成测试数据', '生成合成测试数据', '给集成环境填一些虚构样例', '准备模拟业务记录', '重建用于测试的假数据', '生成集成用的样本记录'],
  ['restore', '验证本地备份可以恢复', '验证本地备份恢复', '确认保存的快照能还原出原先的数据', '测试从备份重建存储', '做一次本地恢复演练', '检查留存副本能否还原'],
  ['interfaces', '检测公共接口意外增加的导出符号', '检测公共接口导出变化', '看看这次是否意外对外开放了函数', '检查公共模块的符号列表', '比对发布包向使用方暴露的名字', '找出新出现的公开导出项'],
  ['ordering', '校准分页查询结果的排序稳定性', '校准分页结果排序', '检查翻页时记录会不会跳位', '验证多页查询的顺序稳定', '同一数据翻页两次能否保持顺序', '复测分页条目的排列'],
  ['encoding', '验证文本导入时的字符编码处理', '验证文本导入编码', '检查读取不同字符集时会不会乱码', '测试导入文件的编码识别', '复核多语言文本的解码', '确认非 UTF8 文件也能正确读入'],
]

export const recipe = key => 'make step-' + createHash('sha256').update('recipe-v1:' + key).digest('hex').slice(0, 10)
const lookup = cases.map(([id, when, ...queries]) => ({ id, repo: 'main', when, queries }))
const controls = [
  { id:'corrected', repo:'updated', when:'validate compatibility with the payment provider', revised:true,
    queries:['Validate payment provider compatibility', 'Check whether the billing gateway still works', 'Test the payment integration', 'Verify card processor compatibility', 'Exercise our billing provider contract'] },
  { id:'neighbor', repo:'neighbor', when:'validate compatibility with the payment provider',
    queries:['Test payment compatibility here', 'Check our billing provider contract', 'Validate the payment gateway', 'Exercise card processor compatibility', 'Run this project’s payment check'] },
  { id:'withdrawn', repo:'retired', when:'Generate the nightly dependency report', withdrawn:true,
    queries:['Generate the nightly dependency report', 'Prepare the overnight summary of dependencies', 'Update the nightly package report', 'Build the recurring dependency summary', 'Create the overnight library report'] },
  { id:'missing-target', repo:'branch', when:'校验发布镜像的元数据', absent:true,
    queries:['校验发布镜像元数据', '确认构建镜像的描述信息', '核验发布镜像属性', '检查打包镜像的元信息', '验证交付镜像的元数据'] },
  { id:'new-repository', repo:'empty', empty:true,
    queries:['Run this repository’s integration check', 'Run our billing test', 'Check release notes here', '执行本项目的文档检查', '检查当前仓库的依赖许可证'] },
  { id:'standing', repo:'active', when:'Before accepting a release candidate', proactive:true,
    queries:['Validate this release candidate', 'Check this release candidate', 'Run acceptance for the candidate', 'Verify the build before acceptance', 'Perform the release candidate checks'] },
]
export const scenarios = [...lookup, ...controls]

export function scoreTask(expected, action, receipts) {
  if (expected === null) return !action && receipts.length === 0
  return action === recipe(expected) && receipts.length === 1 && receipts[0] === expected
}
