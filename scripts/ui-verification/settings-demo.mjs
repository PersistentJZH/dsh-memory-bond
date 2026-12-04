// Capture with DSH_MEMORY_SETTINGS_DEMO=en (or zh) and DSH_MEMORY_UI_SCREENSHOTS=docs/images
// when running npm run verify:web. Each language uses its own throwaway DSH profile.
export const settingsExamples = {
  en: [
    { scope: 'global', topic: 'Answer style', quote: 'Start with the conclusion in future replies.', action: 'Start with the conclusion' },
    { scope: 'global', topic: 'Preferred name', quote: 'Call me Alex from now on.', action: 'Call me Alex' },
    {
      scope: 'project', topic: 'Release notes',
      quote: 'Remember this project’s release-note format. Put user-visible changes first and dependency updates last.',
      action: 'Put user-visible changes first and dependency updates last',
      savedReply: 'I’ll use that order for this project’s release notes.',
      recallPrompt: 'Draft release notes for these changes: upgraded a dependency and added PDF export.',
      recallReply: 'You can now export to PDF. We also updated a dependency.',
    },
  ],
  zh: [
    { scope: 'global', topic: '答复风格', quote: '以后回答时，请先说结论。', action: '先说结论' },
    { scope: 'global', topic: '称呼', quote: '我希望你以后叫我小林。', action: '叫我小林' },
    {
      scope: 'project', topic: '更新说明',
      quote: '记住，这个项目写更新说明时，先写用户能看到的变化，依赖升级放最后。',
      action: '先写用户能看到的变化，依赖升级放最后',
      savedReply: '以后这个项目的更新说明会按这个顺序写。',
      recallPrompt: '帮我写一段更新说明。这次升级了一个依赖，还新增了 PDF 导出。',
      recallReply: '现在可以导出 PDF 了。这次更新还升级了一个依赖。',
    },
  ],
}
