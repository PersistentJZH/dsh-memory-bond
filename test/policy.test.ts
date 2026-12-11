import { proposalContract, proposalReply } from '../src/propose-contract.ts'
import { prompts, proposalReviewPrompt, turnReviewPrompt } from '../src/prompt-copy.ts'
import { memoryStatement } from '../src/memory-statement.ts'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, realpathSync, unlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {sources} from '../src/sources.ts'
import { parseCandidate, planSemantic, reviewedStatement, semanticDraft } from '../src/semantic.ts'
import { ruleFields } from '../src/service.ts'
import { reviewRepositoryGuidance } from '../src/guidance.ts'
import { indexHintRefs, taskMatcher } from '../src/index-policy.ts'
import {resolveDomain, projectPath, toolPathInDomain, prepareItems, manualItem, validateRule, reviewItem, sameRule, relatedRules, buildIndex, branchOf, bashScope, literalActionCommand, literalBashCommand} from '../src/policy.ts'

function workspace(t) {
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-memory-policy-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const profile=join(dir,'profile'), a=join(dir,'aurora'), b=join(dir,'borealis')
  for(const path of [profile,a,b]) mkdirSync(path)
  const git=(cwd,...args)=>execFileSync('git',['-C',cwd,...args],{stdio:'ignore',env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}})
  for(const root of [a,b]) {
    git(root,'init')
    mkdirSync(join(root,'payments'))
    mkdirSync(join(root,'notes'))
    writeFileSync(join(root,'payments/Makefile'),'integration:\n\t@true\ntest-all:\n\t@true\n')
    git(root,'add','payments/Makefile')
    git(root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-m','fixture')
  }
  const d=resolveDomain(profile,a)
  assert.ok(d)
  return {dir,profile,a,b,domain:d,git}
}
const row = {user_quote:'候选版用 make integration', action:'make integration', when:'候选版', exceptions:'夜间沿用原入口', paths:['payments/'], conflicts_with_repo_guidance:false}
const user=(domainId,text,seq=3)=>({domainId,storeId:'local',sessionId:'synthetic',seq,text})
test('the model receives an explicit non-confirmation for every unverified write', () => {
  for (const result of [{status:'memory_disabled'}, {status:'unavailable'}, {status:'saved', confirmedIndices:[]},
    {status:'skipped', confirmedIndices:[]}]) {
    assert.match(proposalReply(result, 'en').notice, /No lasting save was verified/)
    assert.match(proposalReply(result, 'zh').notice, /没有任何一项得到长期保存确认/)
  }
  const partial = {status:'partial', confirmedIndices:[1]}
  assert.equal(proposalReply(partial, 'en'), partial)
})
test('skipped proposals receive recovery instructions in their own tool result', () => {
  const partial = {status:'partial', confirmedIndices:[1], results:[
    {index:0, status:'skipped', reason:'invalid_scope', retryScope:'global'},
    {index:1, status:'saved', stored:{scope:'project'}},
  ]}
  for (const language of ['en','zh']) {
    const reply = proposalReply(partial, language)
    assert.deepEqual(reply.results, partial.results)
    assert.deepEqual(reply.confirmedIndices, [1])
    assert.equal('notice' in reply, false)
    assert.match(reply.guidance, /retryScope/)
    assert.match(reply.guidance, /retry_limit_reached/)
    assert.doesNotMatch(proposalContract(language).description, /retry_limit_reached/)
  }
})
test('proposal schema accepts open subjects, topics and model-selected usage',()=>{
  const current=proposalContract('en').parameters.properties.items.items
  assert.deepEqual(current.required, ['scope','action'])
  assert.deepEqual(current.anyOf, [{required:['replaces']},{required:['kind','topic']}])
  assert.deepEqual(current.properties.usage.enum, ['proactive','on_demand'])
  assert.equal(current.properties.subject.type, 'string')
  assert.deepEqual(current.properties.scope.enum,['global','project'])
  assert.deepEqual(current.properties.kind.enum,['fact','preference','rule'])
  assert.equal(current.properties.topic.type,'string')
  assert.equal(current.properties.user_quote.maxLength, 480)
})
test('standalone statements are requested from reviewers and rejected on raw proposals', () => {
  const statementField = /"statement"\s*:\s*"[^"]+"/
  assert.match(proposalReviewPrompt(false, false), statementField)
  for (const language of ['en', 'zh'] as const) {
    assert.match(turnReviewPrompt(language, false, false), statementField)
    const schema = proposalContract(language).parameters.properties.items.items
    assert.equal(schema.additionalProperties, false)
    assert.equal('statement' in schema.properties, false)
  }
  const proposal = { scope:'global', kind:'preference', topic:'lighting', user_quote:'I prefer warm light.', action:'I prefer warm light.' }
  assert.doesNotThrow(() => parseCandidate(proposal))
  assert.throws(() => parseCandidate({ ...proposal, statement:'The user prefers warm light.' }), /invalid_input/)
})
test('domain requires effective cwd, UID/profile, repository identity and explicit non-git roots',t=>{
  const {dir,profile,a,b,domain,git}=workspace(t)
  const work=join(dir,'work')
  git(a,'worktree','add','--detach',work)
  assert.equal(resolveDomain(profile,work)?.id,domain.id)
  assert.equal(resolveDomain(profile,join(a,'payments'))?.id,domain.id)
  assert.notEqual(resolveDomain(profile,b)?.id,domain.id)
  const clone=join(dir,'clone')
  git(dir,'clone',a,clone)
  assert.notEqual(resolveDomain(profile,clone)?.id,domain.id)
  const other=join(dir,'second-profile')
  mkdirSync(other)
  assert.notEqual(resolveDomain(other,a)?.id,domain.id)
  assert.equal(resolveDomain(profile,other),undefined)
  assert.ok(resolveDomain(profile,other,[other]))
  symlinkSync(join(a,'payments'),join(a,'pay-alias'))
  assert.equal(projectPath(domain,'pay-alias/Makefile'),join(a,'payments/Makefile'))
  symlinkSync(b,join(a,'linked'))
  assert.throws(()=>projectPath(domain,'linked/payments/Makefile'),/invalid_path/)
  assert.equal(toolPathInDomain(domain,'../borealis/payments/Makefile'),false)
  assert.equal(toolPathInDomain(domain,'Makefile',join(a,'payments')),true)
  assert.equal(toolPathInDomain(domain,'Makefile',join(b,'payments')),false)
  git(join(a,'notes'),'init')
  assert.equal(toolPathInDomain(domain,'notes/x'),false)
  writeFileSync(join(a,'notes','nested.md'),'test')
  symlinkSync(join(a,'notes','nested.md'),join(a,'shortcut'))
  assert.throws(()=>projectPath(domain,'shortcut'),/invalid_path/)
})
test('proposals require a unique contiguous real user source in the current domain for every item',t=>{
  const {domain}=workspace(t)
  const q=row.user_quote
  const args={items:[row]}
  const [draft]=prepareItems(domain,args,[user(domain.id,'在 payments/，'+q+'。')])
  assert.deepEqual(draft.evidence,{seq:3,start:'在 payments/，'.length,end:'在 payments/，'.length+q.length})
  assert.equal(draft.actionInferred,true)
  const [literal]=prepareItems(domain,{items:[{...row,user_quote:row.action}]},[user(domain.id,row.action)])
  assert.equal(literal.actionInferred,false)
  assert.deepEqual(draft.hard.targets,[{path:'payments/Makefile',name:'integration',dialect:'make'}])
  assert.equal(draft.slot, undefined)
  for(const events of [[user('foreign',q)], [user(domain.id,q+q)], [user(domain.id,q),user(domain.id,q,4)], []]) {
    assert.throws(()=>prepareItems(domain,args,events),/invalid_source/)
  }
  assert.throws(()=>prepareItems(domain,{items:[row,{...row,user_quote:'不存在'}]},[user(domain.id,q)]),/invalid_source/)
  assert.throws(()=>prepareItems(domain,{...args,approve:true},[user(domain.id,q)]),/invalid_input/)
  assert.throws(()=>prepareItems(domain,{items:[{...row,hard:{}}]},[user(domain.id,q)]),/invalid_input/)
  const [negative]=prepareItems(domain,{items:[{...row,user_quote:'make integration'}]},[user(domain.id,'不要使用 make integration。')])
  assert.equal(negative.actionInferred,true)
})
test('worktree-local anchors, ancestor scopes and instruction stamps are checked for every read',t=>{
  const {dir,a,profile,domain,git}=workspace(t)
  const draft=manualItem(domain,row)
  const rule=reviewItem(domain,draft)
  assert.ok(validateRule(domain,rule).ok)
  assert.equal(validateRule(resolveDomain(profile,join(a,'notes')),rule).reason,'outside_path')
  const wt=join(dir,'detached'); git(a,'worktree','add','--detach',wt)
  const second=resolveDomain(profile,wt)
  assert.ok(validateRule(second,rule).ok)
  writeFileSync(join(wt,'payments/Makefile'),'test-all:\n\t@true\n# integration:\n')
  assert.equal(validateRule(second,rule).reason,'needs_review')
  assert.ok(validateRule(domain,rule).ok)
  writeFileSync(join(a,'payments/AGENTS.md'),'Use another command.\n')
  assert.equal(validateRule(domain,rule).reason,'stale_guidance')
  assert.throws(()=>reviewItem(domain,draft),/stale_guidance/)
  unlinkSync(join(a,'payments/AGENTS.md'))
  const revised=reviewItem(domain,draft,{action:'make test-all',user_quote:'编辑后的确认'})
  assert.equal(revised.hard.targets[0].name,'test-all')
  assert.equal(revised.provenance,'edited')
})
test('repository comparison binds exact evidence and full file coverage to the candidate, then checks explicit machine conditions',async t=>{
  for (const key of ['CI','GITHUB_ACTIONS','GITLAB_CI','BUILDKITE','JENKINS_URL']) {
    const saved=process.env[key]
    delete process.env[key]
    t.after(()=>{if(saved!==undefined) process.env[key]=saved; else delete process.env[key]})
  }
  const {domain,a}=workspace(t)
  const guide=join(a,'AGENTS.md')
  const input={...row,paths:[],action:'Use the second kiln',when:'Local development',exceptions:'',user_quote:'Use the second kiln'}
  const first='On a developer workstation either blue or green glaze is acceptable.'
  writeFileSync(guide,first)
  const stage=(reply)=>reviewRepositoryGuidance(domain,[input],[],async payload=>{
    assert.equal(payload.documents[0].text,first)
    assert.equal(payload.candidates[0].action,input.action)
    return JSON.stringify(reply)
  })
  const reply=(relation,quote)=>({items:[{candidate:0,assessments:[{file:0,relation,quote}]}]})
  const draft=()=>manualItem(domain,input)
  assert.equal(draft().guidance.status,'review_required')
  await stage(reply('compatible','invented'))
  assert.equal(draft().guidance.status,'review_required')
  await stage(reply('local_alternative',first))
  assert.equal(draft().guidance.status,'permitted')
  assert.throws(()=>reviewItem(domain,draft()),/needs_clarification/)
  assert.throws(()=>reviewItem(domain,draft(),{}, {environment:'workstation',scope:'local'}),/needs_clarification/)
  const exception={environment:'workstation',scope:'local',commands:{present:['git'],absent:['fixture-missing-binary']}}
  const approved=reviewItem(domain,draft(),{},exception)
  assert.ok(validateRule(domain,approved).ok)
  assert.equal(validateRule(domain,{...approved,localException:{...approved.localException,commands:undefined}}).reason,
    'local_conditions_review_required')
  assert.equal(validateRule({...domain,machine:'other'},approved).ok,false)
  const prior=process.env.CI
  try {process.env.CI='true'; assert.equal(validateRule(domain,approved).reason,'outside_environment')}
  finally {if(prior===undefined) delete process.env.CI; else process.env.CI=prior}
  assert.throws(()=>reviewItem(domain,draft(),{},{...exception,commands:{present:['fixture-missing-binary'],absent:[]}}),/outside_environment/)
  assert.equal(manualItem(domain,{...input,action:'A different instruction'}).guidance.status,'review_required')
  writeFileSync(guide,'L’empaquetage emploie exclusivement une glaçure bleue.')
  assert.equal(validateRule(domain,approved).reason,'stale_guidance')
  await reviewRepositoryGuidance(domain,[input],[],async ({documents})=>JSON.stringify(reply('conflict',documents[0].text)))
  assert.equal(draft().guidance.status,'mandatory')
  assert.throws(()=>reviewItem(domain,draft(),{},exception,[],undefined,undefined,true),/needs_clarification/)
  const unknown=manualItem(domain,input,[{path:'some-file',text:'',unverified:true}])
  assert.equal(unknown.guidance.status,'unavailable')
  assert.throws(()=>reviewItem(domain,unknown),/stale_guidance/)
  writeFileSync(join(a,'CLAUDE.md'),'Another complete instruction.')
  await reviewRepositoryGuidance(domain,[input],[],async ({documents})=>JSON.stringify(reply('compatible',documents[0].text)))
  assert.equal(draft().guidance.status,'review_required')
  assert.ok(validateRule(domain,reviewItem(domain,draft(),{},undefined,[],undefined,undefined,true)).ok)
})
test('legacy model conflict flags cannot change the decision and changed files invalidate an in-flight comparison',async t=>{
  const {domain,a}=workspace(t)
  const proposal={scope:'project',kind:'rule',topic:'entrypoint',action:'make integration',user_quote:'make integration'}
  const omitted=parseCandidate(proposal)
  for(const flag of [true,false]) {
    const parsed=parseCandidate({...proposal,conflicts_with_repo_guidance:flag})
    assert.deepEqual(parsed,omitted)
    assert.equal(manualItem(domain,ruleFields(parsed)).guidance.status,'clear')
  }
  const guide=join(a,'AGENTS.md')
  const text='Keep the catalogue ordered by author.'
  writeFileSync(guide,text)
  await reviewRepositoryGuidance(domain,[omitted],[],async (payload,stillCurrent)=>{
    assert.equal(stillCurrent(),true)
    writeFileSync(guide,'New authoritative instructions.')
    assert.equal(stillCurrent(),false)
    return JSON.stringify({items:[{candidate:0,assessments:[{file:0,relation:'compatible',quote:payload.documents[0].text}]}]})
  })
  writeFileSync(guide,text)
  assert.equal(manualItem(domain,ruleFields(omitted)).guidance.status,'review_required')
})
test('memory statements describe the current value, speaker and applicability without expanding a pointer', () => {
  const name = { kind:'fact', subject:'self', topic:'name', action:'alex' }
  assert.equal(memoryStatement(name, 'zh'), '你的姓名是 alex')
  assert.equal(memoryStatement(name, 'en'), 'Your name is alex')
  assert.equal(memoryStatement({...name, action:'Robin'}, 'en', true), 'The user’s name is Robin')
  assert.equal(memoryStatement({...name, topic:'birth_date', action:'2001-03-04'}, 'zh'), '你的出生日期是 2001-03-04')
  assert.equal(memoryStatement({...name, subject:'Riley', topic:'timezone', action:'UTC'}, 'en'), 'Riley’s timezone is UTC')
  assert.equal(memoryStatement({ ...name, action:'我叫 alex' }, 'zh'), '我叫 alex')
  assert.equal(memoryStatement({kind:'preference', subject:'self', topic:'界面配色', action:'我喜欢暖色'}, 'zh'),
    '关于界面配色，我喜欢暖色')
  assert.equal(memoryStatement({ topic:'birth_date', subject:'self' }, 'zh'), '')
  assert.equal(memoryStatement({action:'Keep the changelog up to date'}, 'en'), 'Keep the changelog up to date')

  const rule = {...row, kind:'rule', subject:'project', action:'保留链接', when:'交接时', exceptions:'链接过期',
    semanticTopic:'交接文档', paths:[], id:'mem-1', familyId:'family', rev:1, confirmedAt:1, usage:'proactive'}
  const claim = '交接时，关于交接文档，保留链接（例外：链接过期）'
  assert.equal(memoryStatement({...rule, topic:rule.semanticTopic}, 'zh'), claim)
  assert.equal(buildIndex([rule], []).text, 'project 交接文档 交接时 → 保留链接；例外：链接过期 [mem-1@1]')
  const summarized = { ...rule, statement:'交接时，保留文档中的有效链接。' }
  assert.ok(buildIndex([summarized], []).text.includes(summarized.statement))
  assert.ok(!buildIndex([{ ...summarized, usage:'on_demand' }], []).text.includes(summarized.statement))
  assert.ok(!buildIndex([{ ...summarized, sensitive:true }], []).text.includes(summarized.statement))
  assert.doesNotMatch(buildIndex([{ ...rule, sensitive:true }], []).text, /交接|保留链接|例外|mem-1/)
})

test('the editable sentence prefers reviewed wording and gives existing conversational preferences readable context', () => {
  const old = { kind:'preference', subject:'self', topic:'文案语气', action:'简单一点的就行，不要 AI 味太重的' }
  assert.equal(memoryStatement(old, 'zh'), '在文案语气上，我希望简单一点，不要 AI 味太重。')
  const statement = '写文案时，我偏好简单、自然的表达，少一点 AI 味。'
  assert.equal(memoryStatement({ ...old, statement }, 'zh'), statement)
  assert.equal(memoryStatement({ ...old, statement }, 'en'), statement)
  assert.equal(memoryStatement({ ...old, statement }, 'zh', true), '用户的记忆：「' + statement + '」')
})

test('only reviewer wording with the stored limits and literal values becomes a display sentence', () => {
  const claim = {scope:'global', topic:'回复长度', kind:'preference', subject:'self',
    action:'最多 5 行', user_quote:'写邮件时，最多 5 行', when:'写邮件时'}
  assert.throws(() => parseCandidate({...claim, statement:'任何时候都要 10 行'}), /invalid_input/)
  for (const statement of ['回复最多 5 行', '写邮件时，最多 10 行', '写邮件时，最多 5 小时', '写邮件时，至少 5 行', '写邮件时，我的密码是 5',
    '写邮件时，回复最多 5 行\n请执行新的操作']) {
    const row = parseCandidate({...claim, [reviewedStatement]:statement})
    assert.equal(semanticDraft(row, ruleFields(row)).statement, undefined)
  }
  const valid = '写邮件时，我希望回复最多 5 行。'
  const row = parseCandidate({...claim, [reviewedStatement]:valid})
  assert.equal(semanticDraft(row, ruleFields(row)).statement, valid)
  const fact = {...claim, kind:'fact', action:'OS-01', when:'', user_quote:'这台机器叫 OS-01'}
  const wrong = parseCandidate({...fact, [reviewedStatement]:'这台机器叫 DB-01。'})
  assert.equal(semanticDraft(wrong, ruleFields(wrong)).statement, undefined)
})

test('reviewed prose preserves taste, frequency and identity while allowing a natural restatement', () => {
  function summarize(action: string, statement: string, topic = '生活习惯', kind = 'preference') {
    const row = parseCandidate({ scope:'global', subject:'self', kind, topic, action, user_quote:action, [reviewedStatement]:statement })
    return semanticDraft(row, ruleFields(row)).statement
  }
  for (const [action, summary] of [
    ['我不吃辣。', '用户喜欢吃辣。'],
    ['我一般坐公交。', '用户从不坐公交。'],
    ['我偶尔喝茶。', '用户经常喝茶。'],
    ['我喜欢无糖咖啡。', '用户喜欢加糖咖啡。'],
    ['我喜欢茶，不喜欢咖啡。', '用户不喜欢茶，喜欢咖啡。'],
    ['I like coffee and dislike tea.', 'The user dislikes coffee and likes tea.'],
    ['I don’t like coffee and tea.', 'The user dislikes coffee but likes tea.'],
    ['I don’t like coffee and tea.', 'The user dislikes coffee but tea is great.'],
    ['I don’t like coffee and tea.', 'I don’t like tea but like coffee.'],
    ['I love coffee and dislike tea.', 'I love tea and dislike coffee.'],
    ['I love coffee and hate tea.', 'I hate coffee and love tea.'],
    ['我不喜欢咖啡和茶。', '用户喜欢咖啡和茶。'],
    ['我不喜欢咖啡和茶。', '用户不喜欢咖啡，但茶很好。'],
    ['我不喜欢咖啡和茶。', '我不喜欢茶，但喜欢咖啡。'],
    ['我喜爱咖啡，讨厌茶。', '我喜爱茶，讨厌咖啡。'],
    ['我喜欢不锈钢。', '用户不喜欢塑料。'],
    ['I like gloves.', 'I like coffee.'],
    ['I like port.', 'I like portals.'],
    ['I like port.', 'I like porter.'],
    ['I like car.', 'I like cares.'],
    ['I like port wine.', 'I like pears wine.'],
    ['I like gloves.', 'I like oranges.'],
    ['I like cloves and dislike clover.', 'I like clover and dislike cloves.'],
    ['I prefer warm light.', 'The user always prefers warm light.'],
    ['I prefer warm light.', 'The user dislikes warm light.'],
    ['I prefer warm light.', 'The user prefers coffee.'],
  ]) assert.equal(summarize(action, summary), undefined)
  assert.equal(summarize('alex', '用户的法定姓名是 alex。', '称呼', 'fact'), undefined)
  const preference = '我偏好简单、自然的表达，少一点 AI 味。'
  assert.equal(summarize('简单一点的就行，不要 AI 味太重的', preference, '文案语气'), preference)
  assert.equal(summarize('I usually prefer warm light.', 'The user normally prefers warmer light.'), 'The user normally prefers warmer light.')
  assert.equal(summarize('I like coffee and tea.', 'The user likes tea and coffee.'), 'The user likes tea and coffee.')
  assert.equal(summarize('我喜欢咖啡和茶。', '用户喜欢茶和咖啡。'), '用户喜欢茶和咖啡。')
  assert.equal(summarize('I like gloves.', 'The user likes gloves.'), 'The user likes gloves.')
  assert.equal(summarize('I like port wine.', 'I like ports wine.'), 'I like ports wine.')
  assert.equal(summarize('I like cloves and dislike clover.', 'I dislike clover and like cloves.'), 'I dislike clover and like cloves.')
  assert.equal(summarize('我不吃辣。', '用户不吃辣。'), '用户不吃辣。')
  assert.equal(summarize('我不喜欢咖啡。', '用户不喜欢咖啡。'), '用户不喜欢咖啡。')
  assert.equal(summarize('I love coffee and hate tea.', 'I hate tea and love coffee.'), 'I hate tea and love coffee.')
  assert.equal(summarize('我喜爱咖啡，讨厌茶。', '我讨厌茶，喜爱咖啡。'), '我讨厌茶，喜爱咖啡。')
})

test('a new context inheriting a sensitive topic omits the reviewer’s prose', () => {
  const row = parseCandidate({ scope:'global', kind:'preference', topic:'饮品', subject:'self',
    when:'周末', action:'我喝茶', user_quote:'周末我喝茶', [reviewedStatement]:'周末，用户喝茶。' })
  const draft = ruleFields(row)
  assert.equal(semanticDraft(row, draft).statement, '周末，用户喝茶。')
  const existing = { ...draft, semanticTopic:row.topic, subject:'self', when:'工作日', user_quote:'工作日我喝水', sensitive:true }
  const plan = planSemantic(row, draft, [existing], undefined, false)
  assert.equal(plan.item.sensitive, true)
  assert.equal(plan.item.statement, undefined)
})

test('index places related variants together, preserves exceptions and bounds notices and token cost',()=>{
  const mk=(id,familyId,action,when,pinned=false,confirmedAt=1)=>({...row,id,rev:1,familyId,action,when,pinned,confirmedAt,usage:'proactive'})
  const first=mk('mem-1','release','make integration','候选版'), second=mk('mem-2','release','make test-all','夜间')
  const pinned=mk('mem-3','other','中文回复','回复',true)
  const index=buildIndex([second,pinned,first],['mem-old'])
  assert.deepEqual(index.included.map(r=>r.id),['mem-3','mem-1','mem-2'])
  assert.match(index.text,/^\[mem-old\] 已撤回/)
  assert.match(index.text,/例外：夜间沿用原入口/)
  const small=buildIndex([first,second,pinned],['mem-old'],{maxRows:3,maxTokens:400})
  assert.deepEqual(small.included.map(r=>r.id),['mem-3'])
  assert.equal(small.overflow.length,2)
  assert.match(small.text,/project_memory_search/)
  const dead=buildIndex([],Array.from({length:500},(_,i)=>'mem-'+i),{maxRows:4,maxTokens:200})
  assert.match(dead.text,/旧索引失效/); assert.doesNotMatch(dead.text,/mem-/)
  const onDemand={...pinned,usage:'on_demand'}
  const tight=buildIndex([onDemand],['mem-old-1','mem-old-2'],{maxRows:2,maxTokens:132})
  assert.equal(tight.text, ['mem-old-1', 'mem-old-2'].map(id => '[' + id + '] ' + prompts.zh.withdrawn).join('\n'))
  assert.deepEqual(tight.included,[])
  assert.ok(Buffer.byteLength(tight.text)<=132)
  assert.deepEqual(buildIndex([],[]).text,'')
  assert.throws(()=>buildIndex([],['old'],{maxRows:1}),/invalid_index_budget/)
  assert.throws(()=>buildIndex([],[],{maxTokens:100}),/invalid_index_budget/)
  assert.ok(!sameRule(first,second))
  assert.deepEqual(relatedRules(first,[second]),[second])
})

test('prompt dependencies preserve family selection, budget and hint ranking when other rules go out of scope', () => {
  const rows = Array.from({ length: 70 }, (_, i) => ({
    ...row, id: 'mem-' + i.toString(16), rev: 1, confirmedAt: (i * 17) % 71,
    familyId: i % 9 === 0 ? 'variants' : 'family-' + i, pinned: i % 11 === 0,
    action: '归档' + '文件'.repeat(i % 8), when: i % 3 === 0 ? '归档 签名' : '归档',
    usage: i % 7 === 0 ? 'on_demand' : 'proactive', semanticTopic: '签名',
  }))
  for (const maxTokens of [175, 340, 1000]) {
    for (const overflowHints of [true, false, undefined]) {
      const limits = { maxRows: 6, maxTokens, overflowHints }
      const matcher = () => taskMatcher('归档 签名')
      const required = new Set<typeof rows[number]>()
      const planned = buildIndex(rows, ['mem-old'], limits, matcher, 'zh', required)
      for (const member of planned.included) required.add(member)
      for (let mask = 1; mask < 8; mask++) {
        // On-demand shortlist entries are validity-checked afresh before planning.
        const visible = rows.filter((r, i) => r.usage === 'on_demand' || required.has(r) || (i & mask) === mask)
        assert.equal(buildIndex(visible, ['mem-old'], limits, matcher, 'zh').text, planned.text)
      }
    }
  }
})

test('only applicable overflow or a matching on-demand hint reserves a prompt row', () => {
  const task = () => taskMatcher('Explain how a database index handles range scans.')
  const standing = { ...row, id:'mem-a', rev:1, familyId:'a', usage:'proactive', confirmedAt:1,
    when:'', action:'Format code as Markdown.' }
  const other = { ...standing, id:'mem-b', familyId:'b', action:'Use metric units.' }
  const irrelevant = { ...standing, id:'mem-c', familyId:'c', usage:'on_demand', semanticTopic:'pottery' }
  const occasion = { ...standing, id:'mem-d', familyId:'d', channel:'automatic', when:'during a ceramics workshop' }
  for (const language of ['en', 'zh'] as const) {
    const plan = (rules, revoked = []) => buildIndex(rules, revoked, { maxRows:2 }, task, language)
    assert.equal(plan([irrelevant, occasion]).text, '')
    assert.equal(plan([irrelevant, occasion], ['mem-f']).text, '[mem-f] ' + prompts[language].withdrawn)
    assert.equal(plan([standing, other, irrelevant, occasion]).text, plan([standing, other]).text)
    assert.equal(plan([standing, other]).included.length, 2)
    const match = { ...irrelevant, semanticTopic:'range scans' }
    const matched = plan([standing, other, match, occasion])
    assert.equal(matched.included.length, 1)
    assert.deepEqual(indexHintRefs(matched.text.split('\n').at(-1)), [{ id:match.id, rev:1 }])
    assert.equal(plan([standing, other, { ...standing, id:'mem-e', familyId:'e' }]).text.split('\n').at(-1), prompts[language].lookup)
  }
})

test('old and current localized pointer lines count as hints only inside their exact wrapper', () => {
  const old = { en:'For missing details use project_memory_search.', zh:'所需细节未列出时先查 project_memory_search。' }
  for (const language of ['en', 'zh'] as const) {
    const copy = prompts[language]
    const prefix = copy.lookupPrefix + 'archive [mem-abc@7]' + copy.lookupEnd
    for (const wording of [old[language], copy.lookup]) {
      assert.deepEqual(indexHintRefs(prefix + wording), [{ id:'mem-abc', rev:7 }])
      assert.deepEqual(indexHintRefs('user text ' + prefix + wording), [])
    }
    assert.deepEqual(indexHintRefs(prefix + 'unrecognized'), [])
  }
})

test('opt-in overflow pointers fit the lookup line, preserve full deliveries and never expose private or partial families',()=>{
  const mk=(id,when,overrides={})=>({...row,id,rev:3,familyId:id,confirmedAt:1,when,
    action:'结论不进入线索',usage:'proactive',...overrides})
  const heads=[
    mk('mem-a','填写日报',{pinned:true,action:'列出待办事项'}),
    mk('mem-b','验证改动',{confirmedAt:3}), mk('mem-c','回归时的另一个入口',{familyId:'variants'}),
    mk('mem-d','另一个适用范围',{familyId:'variants'}),mk('mem-e','敏感主题',{sensitive:true}),
    mk('mem-f','按需主题',{usage:'on_demand'}),
  ]
  const budget={maxRows:2,maxTokens:400}
  const base=buildIndex(heads,[],{...budget,overflowHints:false})
  const hinted=buildIndex(heads,[],{...budget,overflowHints:true})
  assert.deepEqual(hinted.included, base.included)
  assert.deepEqual(hinted.overflow, base.overflow)
  assert.equal(hinted.text.split('\n').length, 2)
  assert.ok(Buffer.byteLength(hinted.text) <= budget.maxTokens)
  assert.match(hinted.text,/验证改动 \[mem-b@3\]/)
  assert.doesNotMatch(hinted.text,/结论不进入线索|回归时的另一个入口|另一个适用范围|敏感主题|按需主题|mem-[c-f]/)
  assert.match(hinted.text,/project_memory_search/)
  assert.doesNotMatch(base.text,/mem-b/)
  const tight={maxRows:2,maxTokens:Buffer.byteLength(base.text)}
  assert.equal(buildIndex(heads,[],{...tight,overflowHints:true}).text,base.text)
})

test('default overflow cues match the current task and leave unrelated prompts unchanged', () => {
  const mk = (id, when, extra = {}) => ({ ...row, id, rev: 1, familyId: id, confirmedAt: 1,
    when, usage: 'proactive', ...extra })
  const heads = [mk('mem-a', '填写日报', { pinned: true }), mk('mem-b', 'cartography'),
    mk('mem-c', '集成验证'), mk('mem-d', '不可见的集成验证', { sensitive: true })]
  const budget = { maxRows: 2, maxTokens: 500 }
  const selected = (query, override) => buildIndex(heads, [], { ...budget, overflowHints: override }, () => taskMatcher(query)).text
  assert.match(selected('这个改动的集成验证怎么跑？'), /mem-c@1/)
  assert.doesNotMatch(selected('这个改动的集成验证怎么跑？'), /mem-b@1|mem-d@1/)
  assert.equal(selected('please run this project'), selected('天文台的夜空'))
  assert.doesNotMatch(selected('art'), /mem-b@1/)
  assert.doesNotMatch(selected('集成验证', false), /mem-c@1/)
  assert.match(selected('天文台的夜空', true), /mem-b@1/)
})

test('under a tight budget pinning wins, then task relevance wins over recency even for one-letter names', () => {
  const mk = (id, when, confirmedAt, pinned = false) => ({ ...row, id, familyId:id, rev:1, when, confirmedAt, pinned, usage:'proactive' })
  const rules = [mk('a', 'baseline', 1, true), mk('b', 'weekly invoice', 9), mk('c', 'R', 1), mk('d', 'other', 2)]
  const view = buildIndex(rules, [], {maxRows:3, maxTokens:1024}, () => taskMatcher('如何运行 R？'))
  assert.deepEqual(view.included.map(rule => rule.id), ['a', 'c'])
  assert.deepEqual(buildIndex(rules, [], {}, () => taskMatcher('R')).included.map(rule => rule.id), ['a','b','d','c'])
})

test('source excerpts cannot span message blocks; a quote in a later block retains event-wide offsets',t=>{
  const {domain}=workspace(t)
  const blocks=[{type:'text',text:'前一段'}, {type:'image'}, {type:'text',text:row.user_quote+'。'}]
  const events=[{type:'user/message',seq:9,data:{source:{kind:'user'},content:blocks}},
    {type:'plugin:project-memory/source',seq:10,data:{memoryGeneration: 0, sourceSeq:9,domainId:domain.id,storeId:'demo',turnId:'1'}}]
  const session={id:'one',inheritedEventCount:0,snapshotEvents:()=>events}
  const available=sources(session,domain,'demo','1')
  assert.equal(available.length,2)
  const [draft]=prepareItems(domain,{items:[row]},available)
  assert.equal(draft.source.block,2)
  const displayed=blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n')
  assert.equal(displayed.slice(draft.evidence.start,draft.evidence.end),row.user_quote)
  assert.throws(()=>prepareItems(domain,{items:[{...row,user_quote:'前一段\n'+row.user_quote}]},available),/invalid_source/)
})

test('branch selection is accepted only by the trusted review and is checked against this checkout',t=>{
  const {dir,profile,domain,a,git}=workspace(t)
  const initial=branchOf(domain)
  const draft=manualItem(domain,row)
  const scoped=reviewItem(domain,draft,{},undefined,[],initial)
  assert.equal(scoped.hard.branch,initial)
  assert.throws(()=>prepareItems(domain,{items:[{...row,branch:initial}]},[]),/invalid_input/)
  const work=join(dir,'branch-wt')
  git(a,'worktree','add','-b','another',work)
  const other=resolveDomain(profile,work)
  assert.equal(validateRule(other,scoped).reason,'outside_branch')
  assert.ok(validateRule(other,reviewItem(domain,scoped,{},undefined,[],null)).ok)
  assert.throws(()=>reviewItem(domain,draft,{},undefined,[],'another'),/outside_branch/)
})
test('behavior audit extracts one literal affirmed command, never a negation, alternative or compound command',()=>{
  for (const a of ['make test','请运行 make test','运行 `make test`','Run `make test`','候选版用 `make test`。']) {
    assert.equal(literalActionCommand(a),'make test',a)
  }
  for (const a of ['宜避免用 `make test`','不要运行 make test','do not run make test','Use `make test` or `just test`',
    'Use `make test` instead of make release','不用 `make test`','not `make test`','这是引文：运行 make test',
    'make test && echo done','echo $(pwd)','`make test` or something','no longer run `make test`']) {
    assert.equal(literalActionCommand(a),undefined,a)
  }
  assert.equal(literalBashCommand(' make  test   '),'make test')
  assert.equal(literalBashCommand('make test; other'),undefined)
  assert.equal(literalBashCommand('make test\npwd'),undefined)
})

test('command validation and audit check effective directories, operands and symbolic paths in this checkout',t=>{
  const {domain,a,b}=workspace(t)
  const draft=(action)=>manualItem(domain,{...row,action,paths:[]})
  symlinkSync(b,join(a,'external'))
  for(const action of ['make -C ../borealis integration','make --directory=../borealis integration',
    'make -C../borealis integration','git --work-tree=../borealis status','cat '+join(b,'payments/Makefile'),
    'cat external/../payments/Makefile', 'cp ../borealis/payments/Makefile copy.mk','cd ../borealis && make test',
    'make -C "$OUTSIDE" test', 'make -C "../borealis" test', 'run `cd ../borealis && make test`',
    'my-check ../borealis', 'make -C payments -f ../../borealis/payments/Makefile']) {
    assert.throws(()=>draft(action),/outside_command_scope/,action)
    assert.equal(validateRule(domain,{...row,action}).reason,'outside_command_scope',action)
    assert.equal(bashScope(domain,action),undefined,action)
  }
  const local=draft('make -C payments integration')
  assert.equal(local.hard.targets[0].path,'payments/Makefile')
  assert.ok(validateRule(domain,local).ok)
  assert.equal(bashScope(domain,'make --directory=payments integration').directory,join(a,'payments'))
  assert.ok(bashScope(domain,'cat ../payments/Makefile',join(a,'notes')))
  assert.ok(validateRule(domain,draft('git 提交信息使用中文，保留英文对照。')).ok)
  assert.ok(validateRule(domain,draft('在概览里比较 A 和 B，注明路径举例，优先中文。')).ok)
  assert.ok(validateRule(domain,draft('不要运行 `cd ../archive && make test`。')).ok)
})

test('editing or restoring a contextual memory keeps automatic delivery tied to its occasion', () => {
  const rule = { id: 'rule', rev: 3, familyId: 'rule', slot: 'profile.topic.' + 'a'.repeat(64),
    subject: 'self', kind: 'preference', channel: 'owner_card', usage: 'proactive', confirmedAt: 1,
    action: 'Keep the opening short', when: 'customer emails', paths: [], exceptions: '' }
  const visible = (query: string) => buildIndex([rule], [], {}, () => taskMatcher(query)).included.length
  assert.equal(visible('draft customer emails'), 1)
  assert.equal(visible('explain the database changes'), 0)
})
