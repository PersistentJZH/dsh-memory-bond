// The host loads a single browser script. The build supplies both locale dictionaries.
export function loadMemoryClient(dictionaries) {
  window.__ModuleLoader__.load({
    id: 'dsh-memory-bond',
    factory(require) {
      const React = require('react')
      return { inject: ['connection', 'slots', 'locale', 'sessions', 'workspaces', 'uiWorkspace'], apply: ctx => apply(ctx, React) }
    },
  })

  function apply(ctx, React) {
    const section = 'dsh-memory-bond'
    ctx.effect(() => ctx.locale.register(section, dictionaries))
    const t = ctx.locale.bind(section)
    const h = React.createElement
    const { useEffect, useState, useSyncExternalStore } = React
    const CloseSettings = React.createContext(null)
    const channel = '/api'
    const empty = Object.freeze({ proposals: [], rules: [], saved: [], ready: false })
    const guidanceLabels = {
      mandatory: 'guidance.mandatory', duplicate: 'guidance.duplicate', unavailable: 'guidance.unavailable',
      review_required: 'guidance.review_required', ambiguous: 'guidance.ambiguous', permitted: 'guidance.permitted',
    }
    const fieldStyle = { display: 'grid', gap: '.15rem', marginBlock: '.35rem' }
    const actionStyle = { display: 'flex', gap: '.75rem', marginBlockStart: '.5rem', flexWrap: 'wrap' }

    function controller(connection, sessionId) {
      const viewMethod = sessionId === undefined ? 'get-settings' : 'view'
      let snapshot = empty
      let active
      let detach
      const listeners = new Set()
      const publish = value => {
        snapshot = value
        for (const listener of listeners) listener()
      }
      async function call(method, payload = {}, signal) {
        const args = sessionId === undefined ? payload : { ...payload, sessionId }
        const response = await connection.rpc.call(channel, 'project-memory-ui/' + method, args, signal)
        if (!response.ok) throw Object.assign(Error(response.error.message), { code: response.error.code })
        return response.value
      }
      function refresh(current) {
        active?.abort()
        const run = new AbortController()
        active = run
        if (current) publish({ ...current, ready: true })
        const observe = async () => {
          let version = current?.version
          let lease = current?.lease
          while (!run.signal.aborted) {
            try {
              const result = await call(viewMethod, { version, lease }, run.signal)
              if (run.signal.aborted) return
              version = result.version
              lease = result.lease
              // Open receipt/source details still reauthorize on renewal. Reuse already
              // received collections when the server certifies the session projection.
              publish(result.unchanged ? { ...snapshot, version, lease } : { ...result, ready: true })
            } catch (e) {
              if (run.signal.aborted) return
              // Reconnect/query failures close this view until the host reauthorizes it.
              publish({ ...empty, error: uiError(e) })
              version = undefined
              lease = undefined
              await new Promise(resolve => setTimeout(resolve, 1500))
            }
          }
        }
        void observe()
      }
      function generationChanged() {
        active?.abort()
        publish(empty)
        if (connection.generation?.getSnapshot()) refresh()
      }
      return {
        call, refresh, refreshIfObserved: current => { if (listeners.size) refresh(current) },
        getSnapshot: () => snapshot,
        subscribe: listener => {
          listeners.add(listener)
          if (listeners.size === 1) {
            detach = connection.generation?.subscribe(generationChanged)
            if (!connection.generation || connection.generation.getSnapshot()) refresh()
          }
          return () => {
            listeners.delete(listener)
            if (listeners.size) return
            detach?.()
            active?.abort()
            snapshot = empty
          }
        },
      }
    }
    function label(text, control) { return h('label', { style: fieldStyle }, text, control) }
    function field(name, value, text, options = {}) {
      return label(text, h('input', { name, defaultValue: value || '', maxLength: 4096, ...options }))
    }
    function pathsFrom(text) {
      return String(text).split('\n').map(p => p.trim()).filter(Boolean)
    }
    // A review answers with a receipt: its state is confirmed or rejected.
    function assertAccepted(result) {
      const outcome = result?.state ?? result?.status
      if (outcome && !['pending', 'confirmed', 'rejected', 'duplicate'].includes(outcome))
        throw Object.assign(Error(result.message || result.reason || outcome), { code: result.reason || outcome })
      return result
    }
    function reviewBlocked(item) {
      return ['mandatory', 'duplicate', 'unavailable'].includes(item.guidance?.status)
    }
    function ReviewRelationships({ index, item, related, projectRules }) {
      const [search, setSearch] = useState('')
      const ids = new Set(related.map(r => r.id))
      const other = projectRules.filter(r => !ids.has(r.id))
      const choices = other.filter(r => [r.id, r.topic, r.when, r.action, ...(r.paths || [])]
        .join(' ').toLowerCase().includes(search.toLowerCase()))
      const description = rule => rule.usage === 'on_demand' && rule.topic
        ? t('rule.onDemand', { topic: rule.topic }) : [rule.when, rule.action].filter(Boolean).join(' → ')
      const option = rule => h('option', { key: rule.id, value: rule.id + '@' + rule.rev },
        t('rule.replace', { ref: rule.id + '@' + rule.rev, description: description(rule) }))
      return h(React.Fragment, null,
        related.length > 0 && h('ul', { 'aria-label': t('review.related') }, related.map(r =>
          h('li', { key: r.id }, description(r)))),
        other.length > 0 && label(t('review.findOthers'), h('input', { type: 'search', value: search,
          onChange: e => setSearch(e.target.value) })),
        label(t('review.relationship'), h('select', { name: index + '-relationship',
          defaultValue: item.replace ? item.replace.id + '@' + item.replace.rev : '' },
          h('option', { value: '' }, t('review.choose')), h('option', { value: 'coexist' }, t('review.coexist')),
          related.length > 0 && h('optgroup', { label: t('review.related') }, related.map(option)),
          choices.length > 0 && h('optgroup', { label: t('review.others') }, choices.map(option)))))
    }
    // Imported Markdown stays literal in the editor and receipt. Render common inline
    // formatting as text and React elements; link destinations remain inspectable.
    function importPreview(text, query) {
      const tokens = /(`+)([^\n]+?)\1|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^()\s]+)\)/gu
      const parts = []
      let end = 0
      for (const match of text.matchAll(tokens)) {
        parts.push(highlight(text.slice(end, match.index), query))
        const [, ticks, code, bold, label, destination] = match
        parts.push(ticks ? h('code', { key: match.index }, highlight(code, query)) :
          bold ? h('strong', { key: match.index }, highlight(bold, query)) :
          h(React.Fragment, { key: match.index }, highlight(label, query), ' (',
            h('code', null, highlight(destination, query)), ')'))
        end = match.index + match[0].length
      }
      parts.push(highlight(text.slice(end), query))
      return parts
    }
    function Row({ item, index, rules, source, batch, scope, projectName, query, readOnly, error }) {
      const manual = source?.origin === 'manual'
      const file = source?.fileImport
      const key = name => index + '-' + name
      const id = React.useId()
      const { guidance } = item
      const blocked = reviewBlocked(item)
      const local = guidance?.status === 'permitted'
      const checkGuidance = ['review_required', 'ambiguous'].includes(guidance?.status)
      const [selected, setSelected] = useState(!blocked)
      // Mount the optional fields on first edit and keep the draft if the editor closes.
      const [panel, setPanel] = useState(null)
      const editing = panel === 'edit'
      const [preview, setPreview] = useState(item)
      const related = file ? [] : (item.related ?? []).filter(r => r.scope !== 'profile')
      const hasRelation = related.length > 0 || Boolean(item.replace)
      const relationships = () => h(ReviewRelationships, { index, item, related, projectRules: rules })
      useEffect(() => {
        if (selected && !blocked && ['needs_clarification', 'needs_resolution', 'repo_guidance_review_required'].includes(error?.code))
          setPanel('edit')
      }, [error])
      const exceptionFields = () => h(React.Fragment, null,
        field(key('environment'), '', t('review.environment'), { required: local }),
        field(key('scope'), '', t('review.exceptionScope'), { required: local }),
        field(key('present'), '', t('review.presentCommands')),
        field(key('absent'), '', t('review.absentCommands')))
      const guidanceCheck = () => h('label', { className: 'dpm-review-check' },
        h('input', { name: key('guidanceReviewed'), type: 'checkbox', required: checkGuidance }), t('review.guidanceReviewed'))
      function toggleEdit(event) {
        if (!editing) { setPanel('edit'); return }
        const form = event.currentTarget.form
        const action = form.elements.namedItem(key('action'))
        if (!action.reportValidity()) return
        const fields = new FormData(form)
        setPreview({ action: action.value, when: fields.get(key('when')), exceptions: fields.get(key('exceptions')),
          paths: pathsFrom(fields.get(key('paths'))), hard: { branch: fields.get(key('branch')) } })
        setPanel('preview')
      }
      const title = h('span', { className: 'dpm-review-title' }, file ? importPreview(preview.action, query) : highlight(preview.action, query))
      const constraints = [
        preview.when && [t('detail.when'), preview.when],
        preview.exceptions && [t('review.exceptions'), preview.exceptions],
        preview.paths?.length > 0 && [t('detail.paths'), preview.paths.join(t('listSeparator'))],
        preview.hard?.branch && [t('review.branch'), preview.hard.branch],
      ].filter(Boolean)
      return h('div', { className: 'dpm-review-item' },
        batch ? h('label', { className: 'dpm-review-check' },
          h('input', { type: 'checkbox', name: 'selected', value: String(index), checked: selected, disabled: blocked || readOnly,
            onChange: event => setSelected(event.target.checked) }), title)
          : h(React.Fragment, null, h('input', { type: 'hidden', name: 'selected', value: String(index), disabled: blocked }), title),
        !batch && h('p', { className: 'dpm-meta' }, h(ScopeLabel, { scope, projectName })),
        constraints.length > 0 && !editing && h('dl', { className: 'dpm-review-conditions' }, constraints.map(([name, text]) =>
          h(React.Fragment, { key: name }, h('dt', null, name), h('dd', null, highlight(text, query))))),
        guidanceLabels[guidance?.status] && h('p', { className: 'dpm-review-note', role: 'note' }, t(guidanceLabels[guidance.status]),
          guidance.path ? ' · ' + guidance.path : '', guidance.excerpt ? ' · ' + guidance.excerpt : ''),
        h('fieldset', { className: 'dpm-review-fields', disabled: !selected || blocked || readOnly, 'aria-label': t('review.title') },
          checkGuidance && guidanceCheck(),
          local && exceptionFields(),
          hasRelation && relationships(),
          h('div', { className: 'dpm-review-tools' },
            !blocked && h('button', { type: 'button', className: 'dpm-tool', 'aria-expanded': editing,
              'aria-controls': id, onClick: toggleEdit }, t(editing ? 'review.done' : 'edit')),
            h('details', { className: 'dpm-review-source', 'data-review-source': true },
              h('summary', null, t('review.source')),
              h('div', { className: 'dpm-review-evidence' },
                file ? h('p', null, t('source.fileImport', file)) :
                  h(React.Fragment, null,
                    h('p', null, source?.toolResult ? t('source.toolResult', source.toolResult) :
                      manual ? t('source.manual') : t('source.excerpt')),
                    source?.turnId != null && h('p', { className: 'dpm-meta' }, t('turn', { number: source.turnId }),
                      source.sessionId && ' · ' + t('session', { id: source.sessionId }))),
                !source?.toolResult && item.user_quote && h('blockquote', null, item.user_quote),
                item.actionInferred && !file && !manual && !source?.toolResult && item.action !== item.user_quote &&
                  h('p', null, t('review.verifyAction')),
                guidance?.files?.filter(f => f.path !== file?.path || f.hash !== file?.sha256)
                  .map(f => h('p', { key: f.path, className: 'dpm-meta' }, f.path, ' · ', f.hash))))),
          h('div', { className: 'dpm-review-editor', id, hidden: !editing },
            panel && h(React.Fragment, null,
              label(t('content'), h('textarea', { name: key('action'), required: true, defaultValue: item.action, maxLength: 4096, rows: 2 })),
              field(key('when'), item.when, t('review.when')),
              h('details', null, h('summary', null, t('review.moreConditions')),
                field(key('exceptions'), item.exceptions, t('review.exceptions')),
                label(t('review.paths'), h('textarea', { name: key('paths'), rows: 2, defaultValue: item.paths.join('\n') })),
                field(key('branch'), item.hard?.branch, t('review.onlyBranch'))),
              !source?.toolResult && !file && label(manual ? t('review.manualQuote') : t('review.quote'),
                h('textarea', { name: key('user_quote'), rows: 2, defaultValue: item.user_quote, maxLength: 4096 })),
              !checkGuidance && guidance?.files?.length > 0 && guidanceCheck(),
              !local && (file || checkGuidance) && h('details', { 'data-file-exception': true, open: error?.code === 'needs_clarification' || undefined },
                h('summary', null, t('review.fileException')), exceptionFields()),
              !file && !hasRelation && rules.length > 0 && h('details', { 'data-review-relationship': true, open: error?.code === 'needs_resolution' || undefined },
                h('summary', null, t('review.related')), relationships())))))
    }
    function reviewRows(data, items) {
      return data.getAll('selected').map(value => {
        const index = Number(value)
        const original = items[index]
        const get = (name, fallback = '') => String(data.get(index + '-' + name) ?? fallback).trim()
        const quote = data.get(index + '-user_quote')
        // Textareas normalize line endings. Keep the exact evidence when its displayed text is unchanged.
        const userQuote = quote === null || quote === original.user_quote.replace(/\r\n?/g, '\n') ? original.user_quote : String(quote)
        const relation = get('relationship')
        const split = relation.lastIndexOf('@')
        return { index, changes: {
          when: get('when', original.when), action: get('action', original.action), user_quote: userQuote,
          exceptions: get('exceptions', original.exceptions), paths: pathsFrom(get('paths', original.paths.join('\n'))),
        }, branch: get('branch', original.hard?.branch) || null, ...(relation === 'coexist' ? { coexist: true } : {}),
        ...(split < 0 ? {} : { replace: { id: relation.slice(0, split), rev: Number(relation.slice(split + 1)) } }),
        ...(get('guidanceReviewed') && { guidanceReviewed: true }),
        ...(get('environment') ? { exception: { environment: get('environment'), scope: get('scope'),
          commands: { present: get('present').split(/\s+/u).filter(Boolean), absent: get('absent').split(/\s+/u).filter(Boolean) } } } : {}) }
      })
    }
    function Card({ ctl, proposal, rules, memoryEnabled, scope, projectName, query, readOnly, announce }) {
      const batch = proposal.items.length > 1
      const [seenRevision, setSeenRevision] = useState(proposal.revision)
      const changed = seenRevision !== proposal.revision
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      async function submit(event) {
        event.preventDefault()
        const form = event.currentTarget
        const reject = event.nativeEvent.submitter?.value === 'reject'
        const selections = reject ? [] : reviewRows(new FormData(form), proposal.items)
        if (!reject && changed) return
        if (!reject && selections.length === 0) { setError({ message: t('review.empty') }); return }
        if (busy || readOnly) return
        setBusy(true)
        setError(null)
        try {
          assertAccepted(await ctl.call('review', {
            id: proposal.id, revision: proposal.revision, digest: proposal.digest, selections,
          }))
          announce(t(reject ? 'review.ignored' : 'review.remembered', { count: reject ? proposal.items.length : selections.length }))
        } catch (e) {
          const code = e.code === 'review_failed' ? e.message : e.code || e.message
          setError({ message: uiError(e), code })
        } finally { setBusy(false); ctl.refresh() }
      }
      return h('form', { onSubmit: submit, tabIndex: -1, 'aria-label': t('review.title'), 'data-memory-card': proposal.id },
        batch && h('div', { className: 'dpm-review-batch' },
          h('p', { className: 'dpm-meta' }, h(ScopeLabel, { scope, projectName })),
          h('p', null, t('review.batchHint'))),
        memoryEnabled === false && h('p', { role: 'note' }, t('review.enable')),
        changed && h('p', { role: 'alert' }, t('review.changed'), ' ',
          h('button', { type: 'button', onClick: () => setSeenRevision(proposal.revision) }, t('review.checked'))),
        proposal.items.map((item, index) => h(Row, { key: proposal.digest + ':' + index, index, item,
          rules, source: proposal.source, batch, scope, projectName, query, readOnly: readOnly || busy, error })),
        error && h('p', { role: 'alert' }, error.message),
        h('footer', { className: 'dpm-actions dpm-review-actions' },
          h('button', { type: 'submit', value: 'accept', disabled: readOnly || busy || changed || proposal.items.every(reviewBlocked) },
            t(batch ? 'review.confirmBatch' : 'review.confirm')),
          h('button', { type: 'submit', formNoValidate: true, value: 'reject', disabled: readOnly || busy },
            t(batch ? 'review.rejectBatch' : 'review.reject'))))
    }
    // The DSH settings shell shares its root store between the sidebar and shortcut.
    let requestedReview
    function Inbox({ ctl, sessionId }) {
      const view = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      if (!view.ready) return null
      const pending = view.proposals.filter(p => p.state === 'pending')
      if (!pending.length) return null
      const count = pending.reduce((total, p) => total + p.count, 0)
      const message = t(count === 1 ? 'review.hintOne' : 'review.hintMany', { count })
      const shell = (ctx.slots.entriesOfSlot?.('sidebar.settings') || ctx.slots.entries('sidebar.settings'))[0]
      const openSection = shell?.store?.create?.()?.actions?.openSection
      return openSection ? h('button', { type: 'button', 'data-memory-inbox': true, className: 'dpm-review-hint',
        onClick: () => {
          requestedReview = { sessionId, root: view.context.root, projectKey: view.context.projectKey, id: pending[0].id }
          openSection(section)
        } }, message, ' · ', h('span', null, t('review.hintOpen'))) :
        h('span', { className: 'dpm-review-hint' }, message, ' · ', t('review.hintPath'))
    }
    function topicLabel(topic) {
      return topic
    }
    function subjectLabel(subject) {
      if (subject === 'self') return t('subject.self')
      if (subject === 'project') return t('subject.project')
      return subject
    }
    // All chat footers share one stylesheet, including when a long conversation is restored.
    ctx.effect(() => {
      const style = document.createElement('style')
      style.textContent = `
        .dpm-review-hint {
          -webkit-app-region:no-drag;color:var(--dsw-alias-label-secondary, GrayText);
          font:inherit;font-size:12px;line-height:1.5;
        }
        button.dpm-review-hint {border:0;background:none;padding:4px 6px;border-radius:4px;cursor:pointer}
        .dpm-review-hint span {text-decoration:underline;text-underline-offset:3px}
        .dpm-review-hint:focus-visible {outline:2px solid currentColor}
        .dpm-turn-panel {
          --turn-ink: var(--dsw-alias-label-primary, CanvasText);
          --turn-muted: var(--dsw-alias-label-secondary, GrayText);
          box-sizing:border-box;max-inline-size:36rem;min-inline-size:0;margin-block:4px;
          padding:0;border:0;background:transparent;color:var(--turn-ink);font:inherit;font-size:13px;line-height:1.55;
        }
        .dpm-turn-panel:not([open]) {inline-size:fit-content;max-inline-size:100%}
        .dpm-turn-panel :is(p,ul) {margin:0}
        .dpm-turn-panel>summary {
          display:flex;align-items:center;gap:7px;inline-size:fit-content;max-inline-size:100%;min-block-size:28px;
          box-sizing:border-box;padding:2px 4px;border-radius:4px;color:var(--turn-muted);
          cursor:pointer;list-style:none;font-weight:550;
        }
        .dpm-turn-panel>summary::-webkit-details-marker {display:none}
        .dpm-turn-panel>summary svg {flex:none}
        .dpm-turn-counts {font-size:12px;font-weight:400}
        .dpm-turn-panel>summary::after {
          content:"";flex:none;width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;
          transform:rotate(-45deg);
        }
        .dpm-turn-panel[open]>summary::after {transform:rotate(45deg)}
        .dpm-turn-panel summary:hover,.dpm-turn-panel button:hover {color:var(--turn-ink)}
        .dpm-turn-panel :is(summary,button):focus-visible {outline:2px solid currentColor;outline-offset:1px}
        .dpm-turn-body {padding-block:2px 6px;padding-inline:29px 4px;overflow-wrap:anywhere}
        .dpm-turn-body>p {color:var(--turn-muted);margin-block:4px}
        .dpm-turn-body>[data-memory-saved]:not(:first-child) {margin-block-start:14px}
        .dpm-turn-body [data-memory-saved]>strong {font-size:12px;font-weight:600}
        .dpm-turn-body [data-memory-saved-entry] {margin-block-start:5px}
        .dpm-saved-head {
          display:flex;align-items:baseline;flex-wrap:wrap;column-gap:10px;
        }
        .dpm-saved-head>span {font-weight:550}
        .dpm-turn-body .dpm-saved-content {margin-block-start:2px;white-space:pre-wrap}
        .dpm-turn-panel button {
          min-block-size:24px;padding:0 2px;border:0;border-radius:3px;background:transparent;
          font:inherit;font-size:12px;color:var(--turn-muted);cursor:pointer;text-decoration:underline;text-underline-offset:3px;
        }
        .dpm-turn-panel button:disabled {opacity:.5;cursor:default}
        .dpm-receipt-list {margin-block-start:8px}
        .dpm-receipt-item {margin:0;padding:0;border:0;background:transparent;min-width:0}
        .dpm-receipt-item>summary {
          display:grid;grid-template-columns:minmax(0,1fr) auto 7px;align-items:center;column-gap:8px;
          padding:6px 4px 6px 0;list-style:none;cursor:pointer;border-radius:3px;
        }
        .dpm-receipt-item>summary::-webkit-details-marker {display:none}
        .dpm-receipt-item>summary::after {
          content:"";width:5px;height:5px;box-sizing:border-box;border:solid var(--turn-muted);
          border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);
        }
        .dpm-receipt-item[open]>summary::after {transform:rotate(45deg)}
        .dpm-receipt-item>summary strong {font-weight:600}
        .dpm-receipt-item-meta,.dpm-request-count,.dpm-request-ref {font-size:12px;color:var(--turn-muted)}
        .dpm-receipt-item-meta {display:block}
        .dpm-request-count {white-space:nowrap}
        .dpm-receipt-history {list-style:none;margin:0;padding:0;padding-inline-start:12px}
        .dpm-receipt-history li {margin-block:4px 8px}
        .dpm-receipt-history strong {font-size:12px;font-weight:600}
        .dpm-turn-body .dpm-request-ref {margin-block:4px 10px;padding-inline-start:12px}
        .dpm-turn-body code {font:inherit;font-family:ui-monospace,monospace}
      `
      document.head.append(style)
      return () => style.remove()
    })
    function SavedContent({ ctl, id, rev }) {
      const [reply, setReply] = useState()
      const [retry, setRetry] = useState(0)
      useEffect(() => {
        const abort = new AbortController()
        ctl.call('manage', { op: 'read', args: { id, rev } }, abort.signal)
          .then(({ result }) => {
            if (result?.status) throw Error(result.status)
            if (!abort.signal.aborted) setReply({ ctl, id, rev, action: result.action })
          })
          .catch(error => { if (!abort.signal.aborted) setReply({ ctl, id, rev, error }) })
        return () => abort.abort()
      }, [ctl, id, rev, retry])
      if (reply?.ctl !== ctl || reply.id !== id || reply.rev !== rev)
        return h('p', { role: 'status' }, t('loading'))
      if (reply.error) return h('p', { role: 'alert' }, uiError(reply.error), ' ',
        h('button', { type: 'button', onClick: () => setRetry(n => n + 1) }, t('reload')))
      return h('p', { className: 'dpm-saved-content' }, reply.action)
    }
    function Saved({ ctl, items, open, readOnly, memoryEnabled }) {
      const [busy, setBusy] = useState(() => new Set())
      const [error, setError] = useState('')
      const mark = (id, on) => setBusy(current => {
        const next = new Set(current)
        if (on) next.add(id)
        else next.delete(id)
        return next
      })
      async function undo(item, button) {
        if (busy.has(item.id)) return
        const summary = button.matches(':focus-visible') && button.closest('details')?.querySelector('summary')
        mark(item.id, true)
        setError('')
        try {
          await ctl.call('manage', { op: 'undo', args: { id: item.id, rev: item.rev } })
          if (summary?.isConnected && (document.activeElement === document.body || document.activeElement === button))
            summary.focus({ preventScroll: true })
        } catch (e) {
          setError(uiError(e))
        } finally {
          mark(item.id, false)
          ctl.refresh()
        }
      }
      return h('section', { 'data-memory-saved': true, 'aria-label': t('turnReceipts.savedHeading') },
        h('strong', null, t('turnReceipts.savedHeading')),
        items.map(item => {
          const topic = item.topic || t('memory')
          const undoLabel = item.hasPrevious ? t('saved.restore') : t('withdraw')
          const scope = item.scope === 'profile' ? t('scope.global') : t('scope.project')
          const detail = scope + ' · ' + (!memoryEnabled ? t('memoryDisabled') : item.usage === 'on_demand' ? t('usage.onDemand') : t('usage.proactive'))
          return h('div', { key: item.id + '@' + item.rev, 'data-memory-saved-entry': item.id },
            h('div', { className: 'dpm-saved-head' },
              h('span', { title: detail }, t(item.rev === 1 ? 'saved.remembered' : 'saved.updated', { topic })),
              !item.reviewed && h('button', { type: 'button', disabled: readOnly || busy.has(item.id),
                'data-memory-undo': item.id, 'aria-label': t('saved.undo', { action: undoLabel, topic }),
                'aria-description': detail, onClick: event => undo(item, event.currentTarget) }, undoLabel)),
            open && h(SavedContent, { ctl, id: item.id, rev: item.rev }))
        }),
        error ? h('p', { role: 'alert' }, error) : null)
    }
    const receiptSignals = ['hint', 'body', 'cited', 'executed']
    function ReceiptList({ requests, rules }) {
      const byVersion = new Map()
      for (const { step, retry, entries } of requests) {
        for (const entry of entries) {
          const ref = entry.id + '@' + entry.rev
          if (!byVersion.has(ref)) byVersion.set(ref, { id: entry.id, rev: entry.rev, ref, signals: new Set(), history: [] })
          const item = byVersion.get(ref)
          if (entry.body && entry.topic) item.title = entry.topic
          const signals = receiptSignals.filter(key => entry[key])
          for (const key of signals) item.signals.add(key)
          item.history.push({ step, retry, signals })
        }
      }
      // Older or restricted revisions may have no display title. Never label them from a newer revision.
      const rulesByVersion = new Map(rules.map(rule => [rule.id + '@' + rule.rev, rule]))
      const titleCounts = new Map()
      for (const item of byVersion.values()) {
        const rule = rulesByVersion.get(item.ref)
        if (!item.title && item.signals.has('body') && rule?.usage === 'proactive' && rule.sensitive === false && rule.action) {
          const characters = Array.from(rule.action.trim().replace(/\s+/gu, ' '))
          item.title = characters.slice(0, 64).join('') + (characters.length > 64 ? '…' : '')
        }
        item.shortId = item.id.replace(/^mem-/, '').slice(0, 8)
        item.title ||= t('turnReceipts.unnamed', { id: item.shortId })
        titleCounts.set(item.title, (titleCounts.get(item.title) || 0) + 1)
      }
      return h('div', { className: 'dpm-receipt-list' }, Array.from(byVersion.values(), item => {
        const count = item.history.length
        const summary = [t('turnReceipts.version', { rev: item.rev })]
        if (titleCounts.get(item.title) > 1) summary.push(item.shortId)
        summary.push(t(item.signals.has('body') ? 'turnReceipts.summary.body' : 'turnReceipts.summary.hint'))
        for (const key of ['cited', 'executed'])
          if (item.signals.has(key)) summary.push(t('turnReceipts.summary.' + key))
        return h('details', { key: item.ref, className: 'dpm-receipt-item', 'data-memory-ref': item.ref },
          h('summary', null,
            h('span', null, h('strong', null, item.title), h('span', { className: 'dpm-receipt-item-meta' }, summary.join(' · '))),
            h('span', { className: 'dpm-request-count' }, t(count === 1 ? 'turnReceipts.requests.one' : 'turnReceipts.requests.many', { count }))),
          h('ol', { className: 'dpm-receipt-history' }, item.history.map(({ step, retry, signals }) =>
            h('li', { key: step + '-' + retry, 'data-memory-request': step + '-' + retry },
              h('strong', null, t(retry ? 'turnReceipts.retry' : 'turnReceipts.step', { step, retry })),
              signals.map(key => h('div', { key, 'data-memory-signal': key }, t('turnReceipts.' + key)))))),
          h('p', { className: 'dpm-request-ref' }, t('turnReceipts.revision'), ' ', h('code', null, item.ref)))
      }))
    }
    function RequestReceipts({ ctl, answerSeq, view }) {
      const [reply, setReply] = useState()
      const [reload, setReload] = useState(0)
      useEffect(() => {
        const abort = new AbortController()
        ctl.call('turn-receipts', { answerSeq }, abort.signal)
          .then(({ requests, writes }) => {
            if (!abort.signal.aborted) setReply({ ctl, answerSeq, view, requests, writes })
          })
          .catch(error => {
            if (!abort.signal.aborted) setReply({ ctl, answerSeq, view, error })
          })
        return () => abort.abort()
      }, [ctl, answerSeq, view, reload])
      if (reply?.ctl !== ctl || reply.answerSeq !== answerSeq || reply.view !== view)
        return h('p', { role: 'status' }, t('turnReceipts.loading'))
      if (reply.error)
        return h('p', { role: 'alert' }, uiError(reply.error), ' ',
          h('button', { type: 'button', onClick: () => setReload(i => i + 1) }, t('reload')))
      const writes = reply.writes
      return h(React.Fragment, null,
        writes && h('section', { 'data-memory-write-attempts': writes.attempts },
          h('strong', null, t('turnReceipts.attempts', { count: writes.attempts })),
          writes.measured > 0 && h('div', null, t('turnReceipts.comparisons', {
            count: writes.interpretation + writes.repositoryGuidance, interpretation: writes.interpretation, guidance: writes.repositoryGuidance })),
          writes.measured < writes.attempts && h('div', null, t('turnReceipts.unmeasured', { count: writes.attempts - writes.measured })),
          writes.failures.length > 0 && h('ul', null, writes.failures.map(({ attempt, item, reason }) =>
            h('li', { key: attempt + '/' + item }, t(item ? 'turnReceipts.failedItem' : 'turnReceipts.failedCall',
              { attempt, item, reason: t('turnReceipts.reason.' + reason) }))))),
        reply.requests.length ? h(ReceiptList, { requests: reply.requests, rules: view.rules })
          : h('p', { role: 'status' }, t('turnReceipts.empty')))
    }
    function TurnReceipts({ ctl, answerSeq, view, saved }) {
      const [open, setOpen] = useState(false)
      const added = saved.filter(item => item.rev === 1)
      const updated = saved.filter(item => item.rev > 1)
      const counts = [
        added.length && t('turnReceipts.added', { count: added.length }),
        updated.length && t('turnReceipts.updated', { count: updated.length }),
      ].filter(Boolean).join(' · ')
      return h('details', { className: 'dpm-turn-panel', 'data-memory-turn-receipts': answerSeq ?? '',
        onToggle: e => setOpen(e.currentTarget.open) },
        h('summary', null, h(MemorySettingsIcon, { size: 18 }), h('span', null, t('turnReceipts.title')),
          counts && h('span', { className: 'dpm-turn-counts' }, counts)),
        h('div', { className: 'dpm-turn-body' },
          open && answerSeq !== undefined && h(React.Fragment, null,
            h('p', null, t('turnReceipts.description')),
            h(RequestReceipts, { ctl, answerSeq, view })),
          saved.length > 0 && h(Saved, { ctl, items: updated.concat(added), open,
            readOnly: view.context?.readOnly, memoryEnabled: view.memoryEnabled })))
    }
    function Tail({ turn, seq, ctl }) {
      const view = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      if (!view.ready || !turn.end) return null
      const saved = (view.saved || []).filter(item => Number(item.turnId) === turn.turn)
      for (const proposal of view.proposals) {
        if (proposal.state !== 'confirmed' || Number(proposal.turnId) !== turn.turn) continue
        for (const entry of proposal.entries) {
          const rule = view.rules.find(rule => rule.id === entry.id && rule.rev === entry.rev)
          if (rule) saved.push({ id: rule.id, rev: rule.rev, scope: rule.scope, topic: rule.topic, usage: rule.usage, reviewed: true })
        }
      }
      // Without a durable closing reply, DSH passes the turn-end sequence in this same slot.
      const finalNode = turn.data?.get('turn-tail')?.closing?.finalNode
      const hasAnswer = finalNode?.messageId !== undefined && finalNode.seq === seq
      if (!saved.length && !hasAnswer) return null
      return h('div', { 'data-project-memory-turn': turn.turn },
        h(TurnReceipts, { key: seq, ctl, answerSeq: hasAnswer ? seq : undefined, view, saved }))
    }
    // Small monochrome interface glyphs inherit the host palette and text size.
    function memoryIcon(name) {
      return h('span', { className: 'dpm-icon dpm-icon-' + name, 'aria-hidden': true })
    }
    const managerCss = `
      .dpm-settings {
        --dpm-ink: var(--dsw-alias-label-primary, CanvasText);
        --dpm-muted: var(--dsw-alias-label-tertiary, GrayText);
        --dpm-line: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 14%, Canvas));
        --dpm-soft: var(--dsw-alias-bg-module-platform, color-mix(in srgb, CanvasText 5%, Canvas));
        --dpm-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 9%, Canvas));
        --dpm-surface: var(--dsw-alias-bg-layer-2, Canvas);
        --dpm-primary: var(--dsw-alias-brand-primary, CanvasText);
        --dpm-on-primary: var(--dsw-alias-label-primary-inverted, Canvas);
        --dpm-danger: var(--dsw-alias-state-error-primary, light-dark(#a13635, #ffada7));
        --dpm-divider: var(--dsh-hairline-width, 1px) solid var(--dpm-line);
        --dpm-radius: var(--dsw-radius-md, 12px);
        --dpm-radius-sm: var(--dsw-radius-sm, 8px);
        min-width: 0;
        color: var(--dpm-ink);
        font: inherit;
        font-size: 14px;
        line-height: 22px;
        container-type: inline-size;
      }
      .dpm-manager, .dpm-pane, .dpm-manage {width:100%;min-width:0}
      .dpm-pages {display:flex;align-items:center;justify-content:center;gap:12px;padding-block:12px;font-size:13px}
      .dpm-manager *, .dpm-manager *::before, .dpm-manager *::after {box-sizing:border-box}
      .dpm-manager :is(h2,h3,h4,p,ul) {margin:0}
      .dpm-manager ul {list-style:none;padding:0}
      .dpm-manager :is(button,summary,input,select,textarea) {font:inherit;color:inherit}
      .dpm-manager button, .dpm-manager summary, .dpm-manager select {cursor:pointer}
      .dpm-manager button {
        display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:4px 11px;
        border:0;border-radius:var(--dpm-radius-sm);background:var(--dpm-soft);font-size:13px;line-height:20px;
      }
      .dpm-manager :is(button,input,select,textarea,summary):focus-visible {
        outline:2px solid var(--dsw-alias-border-selected, currentColor);outline-offset:2px;
      }
      .dpm-manager button:disabled, .dpm-manager input:disabled {opacity:.5;cursor:default}
      .dpm-manager :is(.dpm-primary,[data-memory-card] button[value=accept]) {
        background:var(--dpm-primary);color:var(--dpm-on-primary);
      }
      .dpm-manager .dpm-danger, .dpm-manager [role=alert] {color:var(--dpm-danger)}
      .dpm-manager [role=alert] {font-size:13px}
      .dpm-manager select, .dpm-manager textarea, .dpm-manager [data-memory-card] input:not([type=checkbox]) {
        min-width:0;max-width:100%;padding:6px 10px;border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);
        background:var(--dpm-surface);color:var(--dpm-ink);
      }
      .dpm-setting-row {
        display:flex;align-items:center;justify-content:space-between;gap:16px;
        padding:16px 0;border-bottom:var(--dpm-divider);
      }
      .dpm-setting-copy {flex:1;min-width:0}
      .dpm-setting-title, .dpm-text {display:block;font-size:14px;font-weight:400;line-height:22px}
      .dpm-setting-desc, .dpm-muted, .dpm-meta {
        color:var(--dpm-muted);font-size:12px;line-height:18px;overflow-wrap:anywhere;
      }
      .dpm-setting-desc {display:block;margin-top:4px}
      .dpm-comparison {display:grid;gap:8px;padding-block:10px}
      .dpm-comparison label {display:flex;align-items:baseline;gap:8px;cursor:pointer}
      .dpm-comparison input {flex:none}
      .dpm-pane {padding-top:24px}
      .dpm-records-card {min-width:0}
      .dpm-records-toolbar {
        display:flex;align-items:center;gap:10px;min-width:0;padding:8px 16px;
        border-bottom:var(--dpm-divider);
      }
      .dpm-records-toolbar .dpm-picker {flex:none;max-width:min(38%, 16rem)}
      .dpm-records-count {flex:none;color:var(--dpm-muted);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}
      .dpm-manage {padding-inline:16px}
      .dpm-records-card > :is([role=alert],[role=status]) {margin:12px 16px}
      .dpm-manage > p[role=status], .dpm-list > p[role=alert] {padding-block:10px}
      .dpm-list > section:last-child > ul > li:last-child {border-bottom:0}
      .dpm-picker {--dpm-picker-ink:var(--dpm-muted);display:inline-flex;align-items:center;position:relative;min-width:0;max-width:100%}
      .dpm-setting-row .dpm-picker {max-width:58%}
      .dpm-picker > .dpm-icon {position:absolute;z-index:1;inset-inline-start:11px;font-size:15px;color:var(--dpm-picker-ink);pointer-events:none}
      .dpm-picker::after {
        content:"";position:absolute;inset-inline-end:12px;top:50%;width:6px;height:6px;
        border-right:1.5px solid var(--dpm-picker-ink);border-bottom:1.5px solid var(--dpm-picker-ink);
        transform:translateY(-75%) rotate(45deg);pointer-events:none;
      }
      .dpm-manager .dpm-picker select {
        appearance:none;field-sizing:content;height:36px;max-width:100%;padding:0 29px 0 11px;
        border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);background:var(--dpm-surface);
        align-items:center;overflow:hidden;white-space:nowrap;font-size:13px;font-weight:500;text-overflow:ellipsis;
      }
      .dpm-manager .dpm-picker:has(> .dpm-icon) select {padding-inline-start:33px}
      .dpm-records-toolbar .dpm-picker select {height:32px;border:0;border-radius:5px;background:transparent;box-shadow:none}
      .dpm-records-toolbar .dpm-picker > .dpm-icon {inset-inline-start:1px}
      .dpm-records-toolbar .dpm-picker:has(> .dpm-icon) select {padding-inline-start:23px}
      .dpm-records-toolbar .dpm-picker:has(> select:open) {--dpm-picker-ink:var(--dpm-ink)}
      .dpm-records-toolbar .dpm-picker:has(> select:open)::after {transform:translateY(-25%) rotate(225deg)}
      @supports (appearance:base-select) {
        .dpm-manager .dpm-picker select.dpm-scope-select, .dpm-scope-select::picker(select) {appearance:base-select}
        .dpm-scope-select::picker-icon {display:none}
        .dpm-manager .dpm-scope-select > button {all:unset;display:block;min-width:0;max-width:100%;pointer-events:none}
        .dpm-scope-select selectedcontent {display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .dpm-scope-select::picker(select) {
          position-area:block-end span-inline-end;
          position-try-fallbacks:block-start span-inline-end,block-end span-inline-start,block-start span-inline-start;
          min-inline-size:max(anchor-size(width), 12rem);max-inline-size:min(24rem, 90vw);max-block-size:min(22rem, 65vh);
          overflow:auto;margin-block:4px;padding:5px;border:var(--dpm-divider);border-radius:var(--dpm-radius);
          background:var(--dpm-surface);color:var(--dpm-ink);box-shadow:0 6px 20px rgb(0 0 0 / .12);
          font-size:13px;line-height:20px;
        }
        .dpm-scope-select {--check-width:14px;--check-gap:8px;--option-inset:9px}
        .dpm-scope-select hr {margin:4px var(--option-inset);border:0;border-block-start:var(--dpm-divider)}
        .dpm-scope-select optgroup {margin:2px 0 0;padding:0;font:inherit}
        .dpm-scope-select legend {
          padding:5px var(--option-inset);padding-inline-start:calc(var(--option-inset) + var(--check-width) + var(--check-gap));
          color:var(--dsw-alias-label-secondary,var(--dpm-ink));font:inherit;font-weight:400;
        }
        .dpm-scope-select option {gap:var(--check-gap);min-height:32px;padding:5px var(--option-inset);border-radius:6px;white-space:normal;overflow-wrap:anywhere}
        .dpm-scope-select option::checkmark {inline-size:var(--check-width);flex:none;text-align:center}
        .dpm-scope-select optgroup option {column-gap:calc(var(--check-gap) + 16px)}
        .dpm-scope-select option:checked {background:var(--dpm-soft);font-weight:600}
        .dpm-scope-select option:is(:hover,:focus-visible) {background:var(--dpm-hover)}
      }
      .dpm-preferences, .dpm-records-card {
        border:var(--dpm-divider);border-radius:var(--dpm-radius);background:var(--dpm-surface);
      }
      .dpm-preferences .dpm-setting-row {align-items:flex-start;padding:12px 16px}
      .dpm-preferences .dpm-setting-row:first-child {border-radius:var(--dpm-radius) var(--dpm-radius) 0 0}
      .dpm-preferences .dpm-setting-row:last-of-type {border:0;border-radius:0 0 var(--dpm-radius) var(--dpm-radius)}
      .dpm-preferences .dpm-setting-title {font-weight:600}
      .dpm-preferences .dpm-setting-desc {margin-top:2px;color:var(--dsw-alias-label-secondary,var(--dpm-muted))}
      .dpm-preferences .dpm-setting-row:has(.dpm-switch:disabled) .dpm-setting-title {color:var(--dpm-muted)}
      .dpm-setting-saving {margin-inline-start:8px;color:var(--dpm-muted);font-size:12px;font-weight:400}
      .dpm-setting-note {
        display:flex;align-items:flex-start;gap:6px;margin-top:6px;color:var(--dpm-muted);
        font-size:12px;line-height:18px;overflow-wrap:anywhere;
      }
      .dpm-setting-note .dpm-icon-clock {font-size:12px;margin-top:3px}
      .dpm-icon-clock::before {content:"";inset:0;border:1px solid;border-radius:50%}
      .dpm-icon-clock::after {content:"";left:46%;top:23%;width:26%;height:33%;border-left:1px solid;border-bottom:1px solid}
      .dpm-setting-feedback {padding:8px 16px;border-top:var(--dpm-divider);font-size:12px;color:var(--dpm-muted)}
      .dpm-switch-control {position:relative;flex:none;width:38px;height:22px}
      .dpm-manager .dpm-switch {
        position:absolute;inset:0;z-index:1;width:100%;height:100%;margin:0;opacity:0;cursor:pointer;
      }
      .dpm-manager .dpm-switch:disabled {opacity:0;cursor:default}
      .dpm-manager .dpm-switch[aria-disabled=true]:enabled {cursor:progress}
      .dpm-switch-track {
        display:block;position:absolute;inset:0;border-radius:999px;corner-shape:round;pointer-events:none;
        background:color-mix(in srgb,var(--dpm-ink) 54%,var(--dpm-surface));transition:background-color .14s ease;
      }
      .dpm-switch-track::after {
        content:"";position:absolute;inset-block-start:3px;inset-inline-start:3px;width:16px;height:16px;
        border-radius:50%;corner-shape:round;background:var(--dpm-on-primary);transition:inset-inline-start .14s ease;
      }
      .dpm-switch:checked + .dpm-switch-track {background:var(--dpm-primary)}
      .dpm-switch:checked + .dpm-switch-track::after {inset-inline-start:19px}
      .dpm-switch:disabled + .dpm-switch-track {filter:grayscale(1);opacity:.4}
      .dpm-switch:focus-visible + .dpm-switch-track {
        outline:2px solid var(--dsw-alias-border-selected,currentColor);outline-offset:3px;
      }
      @media (prefers-reduced-motion:reduce) {
        .dpm-switch-track,.dpm-switch-track::after {transition:none}
      }
      .dpm-manager > [role=status], .dpm-pane > :is([role=alert],[role=status]) {margin-block:16px}
      .dpm-search-wrap {position:relative;display:flex;align-items:center;flex:0 1 14rem;min-width:0;margin-inline-start:auto}
      .dpm-search-wrap > .dpm-icon {position:absolute;inset-inline-start:12px;color:var(--dpm-muted);pointer-events:none}
      .dpm-manager .dpm-search {
        appearance:none;width:100%;min-width:0;height:32px;border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);
        padding:5px 9px;padding-inline-start:35px;background:var(--dpm-surface);font-size:13px;line-height:20px;
      }
      .dpm-search::placeholder {color:var(--dpm-muted)}
      .dpm-search::-webkit-search-cancel-button {display:none}
      .dpm-search-wrap:has(.dpm-clear-search) .dpm-search {padding-inline-end:36px}
      .dpm-search-wrap:has(.dpm-kbd) .dpm-search {padding-inline-end:54px}
      .dpm-kbd {
        position:absolute;inset-inline-end:10px;display:inline-flex;align-items:center;height:21px;padding:0 5px;
        border:var(--dpm-divider);border-radius:5px;font:inherit;font-size:11px;color:var(--dpm-muted);pointer-events:none;
      }
      .dpm-search-wrap:focus-within .dpm-kbd {visibility:hidden}
      @container (max-width:480px) {
        .dpm-kbd {display:none}
        .dpm-search-wrap:has(.dpm-kbd) .dpm-search {padding-inline-end:8px}
      }
      @container (max-width:380px) {
        .dpm-records-toolbar {gap:6px}
        .dpm-records-toolbar .dpm-picker {max-width:36%}
        .dpm-records-count {font-size:11px}
        .dpm-search-wrap > .dpm-icon {inset-inline-start:8px}
        .dpm-manager .dpm-search {padding-inline-start:27px}
      }
      @container (max-width:285px) {
        .dpm-records-toolbar {flex-wrap:wrap}
        .dpm-records-toolbar .dpm-picker {max-width:60%}
        .dpm-search-wrap {flex:1 0 100%}
      }
      .dpm-manager .dpm-clear-search {position:absolute;inset-inline-end:4px;width:28px;min-height:28px;padding:0;background:transparent}
      .dpm-clear-search .dpm-icon {font-size:13px}

      .dpm-section {padding-block-start:8px}
      .dpm-section + .dpm-section {padding-block-start:18px}
      .dpm-section-head {display:flex;align-items:center;gap:7px;padding-block:4px 7px;border-bottom:var(--dpm-divider)}
      .dpm-section-head h4 {font-size:13px;font-weight:600;line-height:20px}
      .dpm-section-head small {
        min-width:19px;padding-inline:5px;border-radius:5px;background:var(--dpm-soft);color:var(--dpm-muted);
        text-align:center;font-size:11px;line-height:18px;font-variant-numeric:tabular-nums;
      }
      .dpm-row, .dpm-pending {padding:12px 0;border-bottom:var(--dpm-divider);overflow-wrap:anywhere}
      .dpm-memory-head {display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
      .dpm-row-copy {min-width:0;flex:1}
      .dpm-text {white-space:pre-wrap;overflow-wrap:anywhere}
      .dpm-row[data-memory-rule], .dpm-row[data-invalid-memory] {padding:0;--dpm-row-indent:20px}
      .dpm-memory-head {padding-block:8px}
      .dpm-manager .dpm-row-toggle {
        display:grid;grid-template-columns:var(--dpm-row-indent) minmax(0,1fr);gap:0;align-items:start;
        flex:1;min-width:0;padding:5px 0;
        background:transparent;text-align:start;color:var(--dpm-ink);
      }
      .dpm-row-toggle::before {
        content:"";width:7px;height:7px;margin:7px 0 0 3px;color:var(--dpm-muted);
        border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);
      }
      .dpm-row-toggle[aria-expanded=true]::before {transform:translateY(-1px) rotate(45deg)}
      .dpm-row-toggle .dpm-row-copy {display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px}
      .dpm-row-toggle[aria-expanded=true] .dpm-row-copy {display:grid;grid-template-columns:minmax(0,1fr)}
      .dpm-row-toggle .dpm-text {min-width:0;font-size:15px;font-weight:500;line-height:22px}
      .dpm-scope-meta {display:flex;flex-wrap:wrap;align-items:baseline;gap:0 5px;font-size:12px}
      .dpm-scope-label {
        display:inline-block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
        vertical-align:bottom;
      }
      .dpm-row-detail {margin-inline-start:var(--dpm-row-indent);font-size:13px;line-height:20px}
      .dpm-row-detail blockquote {margin:6px 0;padding:3px 0 3px 10px;
        border-inline-start:2px solid var(--dpm-line);white-space:pre-wrap;overflow-wrap:anywhere}
      .dpm-row-detail .dpm-profile-quote {margin:0;padding:0;border:0}
      .dpm-profile-quote::before {content:open-quote}
      .dpm-profile-quote::after {content:close-quote}
      .dpm-row-detail code {font:12px/1.55 ui-monospace,monospace;overflow-wrap:anywhere}
      .dpm-detail-fields, .dpm-usage-fields {
        display:grid;grid-template-columns:minmax(66px,max-content) minmax(0,1fr);align-items:baseline;gap:9px 10px;margin:0;
      }
      .dpm-detail-fields {padding-block:0 12px}
      .dpm-row-detail :is(.dpm-detail-fields,.dpm-usage-fields) > dt {
        max-inline-size:7.5em;color:var(--dsw-alias-label-secondary,var(--dpm-muted));font-size:13px;font-weight:400;
      }
      .dpm-row-detail :is(.dpm-detail-fields,.dpm-usage-fields) > dd {min-width:0;margin:0}
      .dpm-source-line {display:flex;flex-wrap:wrap;align-items:baseline;gap:1px 16px}
      .dpm-source-origin {display:inline-flex;align-items:baseline;flex-wrap:wrap;gap:0 5px;color:var(--dpm-muted);font-size:12px}
      .dpm-manager .dpm-source-link {
        min-height:24px;padding:0;border-radius:3px;background:transparent;
        color:var(--dsw-alias-link,LinkText);font-size:13px;font-weight:500;
        text-decoration:underline;text-underline-offset:3px;
      }
      .dpm-source-link:hover {text-decoration-thickness:2px}
      .dpm-source-link[aria-busy=true] {cursor:progress}
      .dpm-source :is(.dpm-evidence-label,.dpm-meta), .dpm-quote-disclosure > summary {
        color:var(--dsw-alias-label-secondary,var(--dpm-muted));font-size:13px;font-weight:400;
      }
      .dpm-source-line + .dpm-evidence-label {display:block;margin-top:5px}
      .dpm-quote-disclosure[open] {flex-basis:100%}
      .dpm-quote-disclosure > summary, .dpm-usage > summary {
        display:flex;align-items:center;gap:8px;min-height:24px;list-style:none;border-radius:3px;
      }
      .dpm-quote-disclosure > summary {width:fit-content}
      :is(.dpm-quote-disclosure,.dpm-usage) > summary::-webkit-details-marker {display:none}
      :is(.dpm-quote-disclosure,.dpm-usage) > summary::before {
        content:"";flex:none;width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);
      }
      :is(.dpm-quote-disclosure,.dpm-usage)[open] > summary::before {transform:translateY(-2px) rotate(45deg)}
      .dpm-usage {border-top:var(--dpm-divider)}
      .dpm-usage > summary {min-height:36px;padding-block:6px;font-size:13px;font-weight:500}
      .dpm-usage-count {margin-inline-start:auto;color:var(--dpm-muted);font-size:12px;font-weight:400;text-align:end}
      .dpm-usage-fields {padding:0 0 15px 14px;gap:5px 10px;font-size:13px}
      .dpm-row-detail > :is(p,strong,blockquote) {display:block;margin-block:10px}
      .dpm-row-detail .dpm-editor {margin:0;padding:14px 0;background:transparent}
      .dpm-row-detail .dpm-editor .dpm-actions, .dpm-row-confirm .dpm-actions {justify-content:flex-end}
      .dpm-row-confirm {display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;
        margin-block:12px;padding:10px;border:var(--dpm-divider);border-radius:var(--dpm-radius-sm);background:var(--dpm-soft)}
      .dpm-row-confirm p {flex:1 1 14rem}
      .dpm-row-confirm .dpm-actions {margin-inline-start:auto}
      .dpm-row-confirm .dpm-danger {background:color-mix(in srgb,var(--dpm-danger) 9%,var(--dpm-surface))}
      .dpm-actions {display:flex;flex-wrap:wrap;align-items:center;gap:4px}
      .dpm-manager .dpm-tool {
        min-height:30px;padding:4px 6px;background:transparent;color:var(--dsw-alias-label-secondary, var(--dpm-muted));
        font-size:12px;white-space:nowrap;
      }
      .dpm-manager .dpm-row-menu-trigger {flex:none;width:32px;min-height:32px;padding:0}
      .dpm-manager .dpm-row-menu-trigger[aria-expanded=true] {color:var(--dpm-ink);background:var(--dpm-soft)}
      .dpm-row-menu {
        position:fixed;inset:auto;margin:0;min-width:min(10rem, calc(100vw - 16px));max-width:calc(100vw - 16px);
        max-height:min(22rem, 65vh);overflow:auto;padding:4px;border:var(--dpm-divider);border-radius:var(--dpm-radius);
        background:var(--dpm-surface);color:var(--dpm-ink);box-shadow:0 6px 20px rgb(0 0 0 / .12);
      }
      @supports (position-area:block-end span-inline-start) {
        .dpm-row-menu {position-area:block-end span-inline-start;justify-self:end;margin-block:4px;
          max-block-size:min(22rem, 65vh, calc(100% - 8px));position-try-order:most-block-size;
          position-try-fallbacks:flip-block,flip-inline,flip-block flip-inline}
      }
      .dpm-manager .dpm-row-menu button {
        display:flex;width:100%;justify-content:flex-start;padding:5px 10px;border-radius:5px;background:transparent;
        text-align:start;font-weight:400;
      }
      .dpm-row-menu button:focus-visible {outline-offset:-2px;background:var(--dpm-soft)}
      .dpm-row-menu hr {margin:3px 4px;border:0;border-block-start:var(--dpm-divider)}
      .dpm-row-menu button[data-destructive] {color:var(--dpm-danger)}
      .dpm-extra, .dpm-editor {
        margin-top:10px;padding:12px;border-radius:var(--dpm-radius-sm);background:var(--dpm-soft);font-size:13px;
      }
      .dpm-extra p+p, .dpm-extra .dpm-actions, .dpm-extra .dpm-meta {margin-top:6px}
      .dpm-extra blockquote {margin:8px 0;padding-inline:12px;border-inline-start:2px solid var(--dpm-muted);white-space:pre-wrap;overflow-wrap:anywhere}
      .dpm-extra code {font-size:12px;overflow-wrap:anywhere}
      .dpm-editor label {display:block;margin-bottom:8px}
      .dpm-manager textarea {display:block;width:100%;resize:vertical;min-height:60px;margin-top:4px}
      .dpm-manager fieldset {min-inline-size:0}
      .dpm-manager [data-memory-card] {display:grid;gap:8px;font-size:13px;line-height:20px;overflow-wrap:anywhere}
      .dpm-review-item, .dpm-review-fields {display:grid;gap:4px;min-width:0}
      .dpm-review-item + .dpm-review-item {border-block-start:var(--dpm-divider);padding-top:10px}
      .dpm-review-title {font-size:15px;font-weight:500;line-height:22px;white-space:pre-wrap}
      .dpm-review-title code {font:.9em ui-monospace,monospace;padding:1px 3px;border-radius:3px;background:var(--dpm-soft)}
      .dpm-review-note, .dpm-review-batch {color:var(--dsw-alias-label-secondary,var(--dpm-muted))}
      .dpm-review-conditions {display:grid;grid-template-columns:fit-content(9em) minmax(0,1fr);gap:2px 8px;margin:2px 0}
      .dpm-review-conditions dt {color:var(--dpm-muted)}
      .dpm-review-conditions dd {margin:0}
      .dpm-review-fields {border:0;margin:0;padding:0}
      .dpm-review-check {display:flex;align-items:baseline;gap:8px}
      .dpm-review-check input {flex:none;align-self:flex-start;margin:4px 0 0}
      .dpm-review-tools {display:flex;flex-wrap:wrap;align-items:baseline;gap:0 12px}
      .dpm-review-tools > button.dpm-tool, .dpm-review-source > summary {
        min-height:26px;padding:2px 0;font-size:12px;color:var(--dsw-alias-label-secondary,var(--dpm-muted));
      }
      .dpm-review-source[open] {flex-basis:100%}
      .dpm-review-source > summary {width:fit-content}
      .dpm-review-evidence, .dpm-review-editor {margin-block:4px;padding:10px 12px;border-radius:var(--dpm-radius-sm);background:var(--dpm-soft)}
      .dpm-review-evidence blockquote {white-space:pre-wrap;margin:6px 0;padding-inline-start:10px;border-inline-start:2px solid var(--dpm-line)}
      .dpm-review-editor summary {padding-block:4px}
      .dpm-review-actions {gap:8px}
      .dpm-review-actions button {min-width:4em}
      .dpm-review-fields > label, .dpm-review-editor label {min-width:0}
      .dpm-manager [data-memory-card] :is(input:not([type=checkbox]),select) {width:100%}
      .dpm-manager [data-memory-card] input[type=checkbox] {accent-color:var(--dpm-primary)}
      .dpm-mark {padding:0 1px;border-radius:2px;background:var(--dpm-hover);color:inherit;font-weight:600}

      .dpm-empty {
        display:grid;justify-items:center;align-content:center;gap:6px;min-height:160px;padding:24px 8px;text-align:center;
      }
      .dpm-empty-icon {
        display:grid;place-items:center;width:36px;height:36px;margin-bottom:4px;border-radius:var(--dpm-radius);
        background:var(--dpm-soft);color:var(--dpm-muted);
      }
      .dpm-empty-icon .dpm-icon {font-size:18px}
      .dpm-empty-title {font-size:14px;line-height:22px;font-weight:500}
      .dpm-empty-copy {max-width:34rem;color:var(--dpm-muted);font-size:12px;line-height:18px}
      .dpm-empty-action {margin-top:6px}
      .dpm-loading {display:flex;align-items:center;gap:8px;padding-block:18px;color:var(--dpm-muted);font-size:13px}
      .dpm-spinner {
        width:12px;height:12px;border:1.5px solid var(--dpm-line);border-top-color:var(--dpm-primary);
        border-radius:50%;animation:dpm-spin .8s linear infinite;
      }
      @keyframes dpm-spin {to{transform:rotate(360deg)}}
      @media (prefers-reduced-motion:reduce) {.dpm-spinner {animation:none}}
      .dpm-toast {
        position:sticky;bottom:12px;width:fit-content;max-width:100%;margin:8px auto 0;padding:6px 12px;
        border-radius:var(--dpm-radius-sm);background:var(--dpm-primary);color:var(--dpm-on-primary);
        overflow-wrap:anywhere;font-size:13px;line-height:20px;pointer-events:none;
      }
      @media (hover:hover) {
        .dpm-manager button:enabled:hover:where(:not(.dpm-row-toggle,.dpm-scope-select > button,.dpm-source-link)), .dpm-manager summary:hover {background:var(--dpm-hover)}
        .dpm-records-toolbar .dpm-picker:hover {--dpm-picker-ink:var(--dpm-ink)}
        .dpm-row-toggle:hover:not([aria-disabled=true])::before {color:var(--dpm-ink)}
        .dpm-manager :is(.dpm-primary,[data-memory-card] button[value=accept]):enabled:hover {background:var(--dpm-primary);opacity:.88}
      }
      .dpm-icon{display:inline-grid;position:relative;width:1em;height:1em;flex:none;place-items:center;font-size:16px;line-height:1}
      .dpm-icon::before,.dpm-icon::after{position:absolute;box-sizing:border-box}
      .dpm-icon-all::before{content:"";inset:2px 1px;border:1.5px solid;border-radius:2px;background:linear-gradient(currentColor,currentColor) center/100% 1.5px no-repeat}
      .dpm-icon-global::before,.dpm-icon-global::after{content:"";border:1.5px solid;border-radius:50%}
      .dpm-icon-global::before{inset:1px;background:linear-gradient(currentColor,currentColor) center/100% 1px no-repeat}
      .dpm-icon-global::after{inset:1px 30%}
      .dpm-icon-project::before{content:"";inset:27% 1px 7%;border:1.5px solid;border-radius:2px 3px 3px 3px}
      .dpm-icon-project::after{content:"";inset:12% 51% 72% 1px;border:1.5px solid;border-bottom:0;border-radius:2px 3px 0 0}
      .dpm-icon-search::before{content:"";left:1px;top:1px;width:64%;height:64%;border:1.5px solid;border-radius:50%}
      .dpm-icon-search::after{content:"";width:40%;bottom:22%;right:0;border-bottom:1.5px solid;transform:rotate(45deg)}
      .dpm-icon-close::before,.dpm-icon-close::after{content:"";width:78%;border-top:1.5px solid;transform:rotate(45deg)}
      .dpm-icon-close::after{transform:rotate(-45deg)}
      .dpm-icon-more::before{content:"";width:3px;height:3px;background:currentColor;border-radius:50%;box-shadow:-5px 0,5px 0}
      @container (max-width:380px) {
        .dpm-setting-row {gap:10px}
        .dpm-memory-head {gap:6px}
        .dpm-detail-fields,.dpm-usage-fields {grid-template-columns:minmax(54px,max-content) minmax(0,1fr);column-gap:7px}
        .dpm-row-detail :is(.dpm-detail-fields,.dpm-usage-fields) > dt {max-inline-size:6em}
        .dpm-source-line {column-gap:10px}
      }
      @container (max-width:260px) {
        .dpm-setting-row:has(select) {align-items:stretch;flex-direction:column;gap:6px}
        .dpm-setting-row .dpm-picker {max-width:100%;align-self:flex-start}
      }
      @media (forced-colors:active) {
        .dpm-manager .dpm-switch, .dpm-manager .dpm-switch:disabled {appearance:auto;opacity:1}
        .dpm-switch-track {display:none}
        .dpm-manager .dpm-picker select, .dpm-manager .dpm-picker select.dpm-scope-select {appearance:auto}
        .dpm-picker::after, .dpm-picker > .dpm-icon {display:none}
        .dpm-manager .dpm-picker:has(> .dpm-icon) select {padding-inline:8px}
        .dpm-scope-select::picker(select) {appearance:auto}
        .dpm-toast {background:Canvas;color:CanvasText;border:1px solid}
      }
    `
    const evidenceLabels = {
      verified_user_quote: 'source.verified',
      retained_quote: 'source.retained',
      confirmed_wording: 'source.confirmed',
      tool_result: 'source.toolEvidence',
      manual: 'source.manual',
      edited: 'source.edited',
      redacted: 'source.redacted',
      receipt: 'source.receipt',
    }
    const kindLabels = {
      preference: 'kind.preference',
      rule: 'kind.rule',
      fact: 'kind.fact',
      episode: 'kind.episode',
      reference: 'kind.reference',
      runbook: 'kind.runbook',
      guard: 'kind.guard',
    }
    const proofLabels = {
      anchored: 'proof.anchored',
      unverified: 'proof.unverified',
      pointer: 'proof.pointer',
      observed_success: 'proof.success',
      user_reported: 'proof.reported',
      user_confirmed: 'proof.confirmed',
    }
    function uiError(error) {
      const code = error.code && error.code !== 'review_failed' ? error.code : error.message
      for (const key of ['error.' + code, 'reason.' + code]) {
        if (Object.hasOwn(dictionaries.en, key)) return t(key)
      }
      return t('error.failed', { code })
    }
    function KnowledgeDetail({ knowledge }) {
      if (!knowledge) return null
      const stages = { locate: t('stage.locate'), diagnose: t('stage.diagnose'), repair: t('stage.repair'), verify: t('stage.verify'), basis: t('stage.basis') }
      return h(
        React.Fragment,
        null,
        knowledge.verification && h('p', null, proofLabels[knowledge.verification] ? t(proofLabels[knowledge.verification]) : knowledge.verification),
        knowledge.source && h('p', null, t('knowledge.source'), knowledge.source),
        knowledge.anchors?.length
          ? h(
              'ul',
              { 'aria-label': t('knowledge.anchors') },
              knowledge.anchors.map((a) =>
                h(
                  'li',
                  { key: a.path + ':' + (a.symbol || '') },
                  h('code', null, a.path),
                  a.symbol ? ' · ' + a.symbol : '',
                  a.digest &&
                    h('span', { className: 'dpm-muted', title: a.digest }, ' · ', a.digest.slice(0, 12)),
                ),
              ),
            )
          : null,
        knowledge.match &&
          h('p', null, t('knowledge.command'), h('code', null, knowledge.match.command), ' · ', knowledge.match.workdir),
        knowledge.steps &&
          h(
            'dl',
            null,
            Object.entries(stages)
              .filter(([key]) => knowledge.steps[key])
              .map(([key, name]) =>
                h(React.Fragment, { key }, h('dt', null, name), h('dd', null, knowledge.steps[key])),
              ),
          ),
        knowledge.proof &&
          h('p', null, t('knowledge.success'), h('code', null, knowledge.proof.command), ' · ', knowledge.proof.workdir),
      )
    }
    function sourceLinkState(id) {
      const sessions = ctx.sessions.list.getSnapshot()
      const workspaces = ctx.workspaces.list.getSnapshot()
      if (workspaces.state === 'error') return 'unavailable'
      if (sessions.phase === 'pending' || workspaces.phase === 'pending') return 'loading'
      if (workspaces.archivedSessionIds.includes(id)) return 'archived'
      return sessions.ids.includes(id) ? 'available' : 'unavailable'
    }
    function subscribeSourceLinks(listener) {
      const unsubscribeSessions = ctx.sessions.list.subscribe(listener)
      const unsubscribeWorkspaces = ctx.workspaces.list.subscribe(listener)
      return () => { unsubscribeSessions(); unsubscribeWorkspaces() }
    }
    function SourceConversation({ source, ctl, id, rev, headRev = rev, profileQuote, onRead }) {
      const close = React.useContext(CloseSettings)
      const sessionId = source.session_id
      const turnLabel = React.useId()
      const availability = useSyncExternalStore(subscribeSourceLinks, () => sourceLinkState(sessionId))
      const pending = React.useRef(null)
      const [opening, setOpening] = useState(false)
      const [error, setError] = useState(false)
      useEffect(() => () => pending.current?.abort(), [ctl, id, rev, headRev, sessionId, source.seq, source.turn, profileQuote])
      async function open(event) {
        if (pending.current || !close || sourceLinkState(sessionId) !== 'available') return
        const request = new AbortController()
        const trigger = event.currentTarget
        pending.current = request
        setError(false)
        setOpening(true)
        try {
          const args = rev === headRev ? { id, rev } : { id, rev: headRev, sourceRev: rev }
          const { result } = await ctl.call('manage', { op: 'source', args }, request.signal)
          if (request.signal.aborted) return
          onRead(result, document.activeElement === trigger)
          if (result?.evidence !== 'verified_user_quote' || result.id !== id || result.rev !== rev ||
              result.source?.session_id !== sessionId || result.source.seq !== source.seq || result.source.turn !== source.turn ||
              (profileQuote !== undefined && result.quote !== profileQuote) ||
              sourceLinkState(sessionId) !== 'available') return
          ctx.uiWorkspace.openSession(sessionId)
          close()
        } catch (err) {
          if (!request.signal.aborted) {
            if (profileQuote !== undefined && ['unavailable', 'conflict', 'not_found'].includes(err.code))
              onRead({ status: err.code }, document.activeElement === trigger)
            else setError(true)
          }
        } finally {
          pending.current = null
          if (!request.signal.aborted) setOpening(false)
        }
      }
      const available = availability === 'available' && typeof close === 'function'
      if (profileQuote !== undefined && !available) return null
      return h(React.Fragment, null,
        h('span', { className: 'dpm-source-origin' },
          available ? h('button', { type: 'button', className: 'dpm-source-link', onClick: open,
            'aria-describedby': source.turn == null ? undefined : turnLabel,
            'aria-busy': opening || undefined, 'aria-disabled': opening || undefined }, t('source.openConversation')) :
            h('span', { role: 'status' }, t(availability === 'archived' ? 'source.conversationArchived'
              : availability === 'loading' ? 'source.loading' : 'source.conversationUnavailable')),
          source.turn != null && h(React.Fragment, null, h('span', { 'aria-hidden': true }, '·'),
            h('span', { id: turnLabel }, t('turn', { number: source.turn })))),
        error && available && h('p', { role: 'alert' }, t('source.openFailed')))
    }
    function detailField(label, value) {
      return h(React.Fragment, null, h('dt', null, t(label)), h('dd', null, value))
    }
    function ProfileQuote({ data, ctl, headRev = data.rev, onRead }) {
      return h(React.Fragment, null,
        data.evidence === 'verified_user_quote' && data.source?.session_id &&
          h(SourceConversation, { source: data.source, id: data.id, rev: data.rev, headRev, ctl,
            profileQuote: data.quote, onRead }),
        h('blockquote', { className: 'dpm-profile-quote' }, data.quote))
    }
    function RuleDetail({ data, ctl, onRead, sourceError, sourceLoading }) {
      const source = data.source
      const verified = data.evidence === 'verified_user_quote'
      const duplicate = verified && data.quote && data.quote.trim() === data.action?.trim()
      const retainedProject = data.scope === 'project' && data.evidence === 'retained_quote'
      const evidenceLabel = evidenceLabels[data.evidence] || (data.quote ? 'source.excerpt' : undefined)
      let profileEvidence
      if (data.scope === 'profile' && data.quote && (verified || data.evidence === 'retained_quote')) {
        profileEvidence = h(ProfileQuote, { data, ctl, onRead })
      } else if (data.scope === 'profile' && data.evidence === 'receipt') {
        profileEvidence = data.manualEdit
          ? h(React.Fragment, null, h('span', null, t('source.manualEdit')), ' · ',
            h('span', { className: 'dpm-meta' }, t('source.version', { rev: data.rev })))
          : h('span', { className: 'dpm-muted' }, t('source.none'))
      }
      return h(React.Fragment, null,
        h('dl', { className: 'dpm-detail-fields' },
          data.when && detailField('detail.when', data.when),
          data.paths?.length > 0 && detailField('detail.paths',
            data.paths.map(path => h('div', { key: path }, h('code', null, path)))),
          h('dt', null, t('source')), h('dd', { className: 'dpm-source' }, sourceError ?
            h('p', { role: 'alert' }, sourceError) : sourceLoading ?
            h('p', { className: 'dpm-muted', role: 'status' }, t('source.loading')) : h(React.Fragment, null,
            profileEvidence || h(React.Fragment, null,
              verified && h('div', { className: 'dpm-source-line' },
                source?.session_id && h(SourceConversation, { source, ctl, id: data.id, rev: data.rev, onRead }),
                duplicate && h('details', { className: 'dpm-quote-disclosure', key: data.rev },
                  h('summary', null, t('source.verifiedShort')), h('blockquote', null, data.quote))),
              !duplicate && evidenceLabel && h('span', { className: 'dpm-evidence-label' }, t(evidenceLabel))),
            data.fileImport && h('p', null, t('source.fileImport', data.fileImport)),
            data.toolResult && h('p', null, t('source.toolResult', data.toolResult)),
            !profileEvidence && !duplicate && data.quote && h('blockquote', null, data.quote),
            !profileEvidence && !data.quote && !data.toolResult && h('p', { className: 'dpm-muted' },
              t(data.hasRetainedQuote ? 'source.historical' : 'source.none')),
            data.formSelection && h('p', null, t('source.formSelection', data.formSelection)),
            retainedProject && h('p', { className: 'dpm-meta', role: 'status' }, t('source.conversationUnavailable')),
            !profileEvidence && !verified && !retainedProject && source?.session_id && h('p', { className: 'dpm-meta' }, t('session', { id: source.session_id }),
              source.turn == null ? '' : ' · ' + t('turn', { number: source.turn })),
            data.scopeClarification && h('p', { className: 'dpm-meta' },
              t('source.scopeClarification', { turn: data.scopeClarification.turnId })))),
          data.exceptions && detailField('review.exceptions', data.exceptions),
          data.localException && detailField('detail.localException', [data.localException.environment, data.localException.scope].join(' · '))),
        h(KnowledgeDetail, { knowledge: data.knowledge }))
    }
    function HistoricalQuote({ ctl, id, headRev, sourceRev, focusTarget }) {
      const [source, setSource] = useState(null)
      useEffect(() => {
        const request = new AbortController()
        ctl.call('manage', { op: 'source', args: { id, rev: headRev, sourceRev } }, request.signal)
          .then(({ result }) => { if (!request.signal.aborted) setSource(result) })
          .catch(err => { if (!request.signal.aborted) setSource({ status: err.code || err.message }) })
        return () => request.abort()
      }, [ctl, id, headRev, sourceRev])
      if (!source) return h('span', { className: 'dpm-muted', role: 'status' }, t('source.loading'))
      if (source.id !== id || source.rev !== sourceRev || source.scope !== 'profile' || !source.quote ||
          !['verified_user_quote', 'retained_quote'].includes(source.evidence))
        return h('span', { role: 'status', className: 'dpm-muted' }, source.status && source.status !== 'not_found'
          ? uiError(Error(source.status)) : t('source.none'))
      function update(result, linkHadFocus) {
        if (linkHadFocus && result?.evidence !== 'verified_user_quote') focusTarget.current?.focus({ preventScroll: true })
        setSource(result || { status: 'not_found' })
      }
      return h(ProfileQuote, { data: source, headRev, ctl, onRead: update })
    }
    function VersionSource({ ctl, rule, sourceRev, single, usageToggle }) {
      const [open, setOpen] = useState(false)
      const toggle = React.useRef(null)
      const quote = (single || open) && h(HistoricalQuote, { ctl, id: rule.id, headRev: rule.rev,
        sourceRev, focusTarget: single ? usageToggle : toggle })
      return h(React.Fragment, null, h('dt', null, t('source.versionQuote', { rev: sourceRev })),
        h('dd', { 'data-memory-source-rev': sourceRev }, single ? quote :
          h('details', { className: 'dpm-quote-disclosure', onToggle: event => setOpen(event.currentTarget.open) },
            h('summary', { ref: toggle }, t('viewSource')), quote)))
    }
    function UsageSummary({ rule, memoryEnabled, withheld, ctl, sourceRevisions }) {
      const [open, setOpen] = useState(false)
      const toggle = React.useRef(null)
      const usage = rule.usageSignals
      const count = usage?.delivered
      return h('details', { className: 'dpm-usage', 'data-memory-usage': true,
        onToggle: event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open) } },
        h('summary', { ref: toggle }, h('span', null, t('signals.details')),
          count != null && h('span', { className: 'dpm-usage-count' }, count === 0 ? t('signals.empty') :
            t(count === 1 ? 'signals.delivered.one' : 'signals.delivered.many', { count }))),
        h('dl', { className: 'dpm-usage-fields' },
          !withheld && rule.delivered !== undefined && detailField('signals.session', t(rule.delivered ? 'delivered' : 'undelivered')),
          usage?.opened != null && detailField('signals.opened',
            t(usage.opened === 1 ? 'signals.count.one' : 'signals.count.many', { count: usage.opened })),
          usage?.lastDelivery != null && detailField('signals.last', new Date(usage.lastDelivery).toLocaleDateString(t('language'))),
          !withheld && memoryEnabled && rule.usage === 'proactive' && detailField('detail.index', t(rule.indexed ? 'indexed' : 'overBudget')),
          !withheld && rule.subject && detailField('detail.subject', subjectLabel(rule.subject)),
          !withheld && rule.topic && detailField('detail.topic', topicLabel(rule.topic)),
          detailField('turnReceipts.revision', h('code', null, rule.id, '@', String(rule.rev))),
          open && sourceRevisions?.map(sourceRev => h(VersionSource, { key: rule.rev + '/' + sourceRev,
            ctl, rule, sourceRev, single: sourceRevisions.length === 1, usageToggle: toggle }))))
    }
    function RowMenu({ disabled, actions, trigger }) {
      const id = React.useId()
      const menu = React.useRef(null)
      const openAtEnd = React.useRef(false)
      const [open, setOpen] = useState(false)
      const items = () => Array.from(menu.current.querySelectorAll('[role=menuitem]:enabled'))
      useEffect(() => {
        const list = menu.current
        function opening(event) {
          if (event.newState !== 'open') return
          // The browser focuses this item while opening, before the deferred toggle event.
          list.querySelector('[autofocus]')?.removeAttribute('autofocus')
          items().at(openAtEnd.current ? -1 : 0)?.setAttribute('autofocus', '')
          openAtEnd.current = false
        }
        function toggled() {
          const showing = list.matches(':popover-open')
          setOpen(showing)
          if (!showing) return
          const rect = trigger.current.getBoundingClientRect()
          const below = innerHeight - rect.bottom - 8
          if (CSS.supports('position-area:block-end span-inline-start')) {
            list.style.positionTryOrder = below >= list.scrollHeight + 2 ? 'normal' : 'most-block-size'
          } else {
            list.style.maxHeight = ''
            const above = rect.top - 8
            const openAbove = below < list.offsetHeight && above > below
            list.style.maxHeight = Math.max(1, Math.min(list.offsetHeight, openAbove ? above : below)) + 'px'
            list.style.left = Math.max(4, Math.min(innerWidth - list.offsetWidth - 4, rect.right - list.offsetWidth)) + 'px'
            list.style.top = (openAbove ? rect.top - list.offsetHeight - 4 : rect.bottom + 4) + 'px'
          }
        }
        list.addEventListener('beforetoggle', opening)
        list.addEventListener('toggle', toggled)
        return () => {
          list.removeEventListener('beforetoggle', opening)
          list.removeEventListener('toggle', toggled)
        }
      }, [])
      function close() {
        menu.current.hidePopover()
        trigger.current.focus({ preventScroll: true })
      }
      function navigate(event) {
        if (event.key === 'Tab' || event.key === 'Escape') {
          close()
          if (event.key === 'Tab') return
        } else {
          const options = items()
          const current = options.indexOf(document.activeElement)
          let next
          switch (event.key) {
            case 'ArrowDown': next = (current + 1) % options.length; break
            case 'ArrowUp': next = (current - 1 + options.length) % options.length; break
            case 'Home': next = 0; break
            case 'End': next = options.length - 1; break
            default: return
          }
          options[next]?.focus()
        }
        event.preventDefault()
        event.stopPropagation()
      }
      return h(React.Fragment, null,
        h('button', { type: 'button', ref: trigger, className: 'dpm-tool dpm-row-menu-trigger', disabled,
          popoverTarget: id, title: t('more'), 'aria-label': t('more'), 'aria-haspopup': 'menu', 'aria-controls': id,
          'aria-expanded': open, onKeyDown: event => {
            if (event.key === 'Escape' && menu.current.matches(':popover-open')) return navigate(event)
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            event.preventDefault()
            openAtEnd.current = event.key === 'ArrowUp'
            if (!menu.current.matches(':popover-open')) trigger.current.click()
          } }, memoryIcon('more')),
        h('div', { id, ref: menu, role: 'menu', 'aria-label': t('more'), popover: 'auto', className: 'dpm-row-menu',
          onKeyDown: navigate }, actions.map(({ label, run, danger }, index) =>
          h(React.Fragment, { key: label },
            danger && index > 0 && !actions[index - 1].danger && h('hr', { role: 'separator' }),
            h('button', { type: 'button', role: 'menuitem', tabIndex: -1, 'data-destructive': danger || undefined, onClick: () => { close(); run() } }, label)))))
    }
    function ScopeLabel({ scope, projectName }) {
      const label = scope === 'profile' ? t('scope.rowGlobal')
        : projectName ? t('scope.rowProject', { name: projectName }) : t('scope.project')
      return h('span', { className: 'dpm-scope-label', 'data-memory-scope': scope, title: label }, label)
    }
    function ManageRow({ rule, scope, projectName, ctl, readOnly, perform, reload, announce, query, memoryEnabled, renewal, withheld = false }) {
      const [expanded, setExpanded] = useState(false)
      const [panel, setPanel] = useState(null)
      const [draft, setDraft] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [loaded, setLoaded] = useState(null)
      const sourceRequest = React.useRef(null)
      const disclosure = React.useRef(null)
      const menuTrigger = React.useRef(null)
      const restoreMenuFocus = React.useRef(false)
      const openedForAction = React.useRef(false)
      const detailsId = React.useId()
      const source = expanded && loaded?.rule === rule && loaded.renewal === renewal ? loaded : null
      const stale = panel != null && panel.rev !== rule.rev
      useEffect(() => {
        // Withheld entries expose only the summary supplied by list/search for this scope.
        if (!expanded || withheld) return
        const abort = new AbortController()
        sourceRequest.current = abort
        ctl.call('manage', { op: 'source', args: { id: rule.id, rev: rule.rev } }, abort.signal)
          .then(({ result }) => {
            if (result?.status) throw Error(result.status)
            if (!abort.signal.aborted) setLoaded({ rule, renewal, result })
          })
          .catch(e => { if (!abort.signal.aborted) setLoaded({ rule, renewal, error: uiError(e) }) })
        return () => abort.abort()
      }, [ctl, rule, expanded, withheld, renewal])
      React.useLayoutEffect(() => {
        if (panel || !restoreMenuFocus.current) return
        const target = menuTrigger.current ?? disclosure.current
        target?.focus({ preventScroll: true })
        restoreMenuFocus.current = false
      }, [panel])
      function collapseRow() {
        sourceRequest.current?.abort()
        setLoaded(null)
        setExpanded(false)
      }
      function toggle() {
        if (busy) return
        setError('')
        if (expanded) {
          collapseRow()
          setPanel(null)
        } else setExpanded(true)
      }
      function updateSource(result, linkHadFocus) {
        if (result?.evidence !== 'verified_user_quote' && linkHadFocus) disclosure.current?.focus({ preventScroll: true })
        setLoaded(result?.id === rule.id && result.rev === rule.rev ? { rule, renewal, result } :
          { rule, renewal, error: uiError(Error(result?.status || 'not_found')) })
      }
      function select(op) {
        if (op === 'revise') setDraft(rule.action)
        openedForAction.current = !expanded
        setExpanded(true)
        setError('')
        setPanel({ op, rev: rule.rev })
      }
      function cancel() {
        restoreMenuFocus.current = true
        if (openedForAction.current) collapseRow()
        setPanel(null)
        setError('')
      }
      async function action(op) {
        if (busy || readOnly || stale || (withheld && op !== 'forget')) return
        const button = disclosure.current
        const row = button.closest('li')
        const nextFocus = op === 'forget' ? row.nextElementSibling?.querySelector('.dpm-row-toggle')
          || row.previousElementSibling?.querySelector('.dpm-row-toggle')
          || row.closest('.dpm-pane')?.querySelector('input[type=search]') : button
        setBusy(true)
        setError('')
        try {
          const answer = await perform(op, { id: rule.id, rev: panel?.rev ?? rule.rev,
            ...(op === 'revise' ? { action: draft.trim() } : {}),
            ...(op === 'usage' ? { usage: rule.usage === 'proactive' ? 'on_demand' : 'proactive' } : {}) })
          if (row.contains(document.activeElement) || document.activeElement === document.body)
            nextFocus?.focus({ preventScroll: true })
          if (panel && openedForAction.current) collapseRow()
          setPanel(null)
          announce(answer?.status === 'pending' ? t('notice.pending') : t({
            revise: 'notice.revise', forget: 'notice.forget',
            usage: 'notice.usage',
          }[op]))
          reload()
        } catch (e) {
          setExpanded(true)
          setError(uiError(e))
        } finally {
          setBusy(false)
        }
      }
      const onDemand = rule.usage !== 'proactive'
      const kind = kindLabels[rule.kind] ? t(kindLabels[rule.kind]) : rule.kind
      const showFactTopic = scope === 'profile' && rule.kind === 'fact' && Boolean(rule.topic)
      const labels = showFactTopic ? [subjectLabel(rule.subject), topicLabel(rule.topic)] : [kind]
      const title = rule.action || t(rule.scope === 'profile' ? 'withheld.profile' : 'withheld.project', { kind: kind || t('memory') })
      const usageLabel = onDemand ? (rule.kind === 'fact' ? '' : t('usage.onDemand')) : t('usage.proactive')
      const meta = withheld ? rule.reasonText || t('reason.unavailable') : [...labels, usageLabel,
        rule.pinned && !onDemand ? t('pinned') : ''].filter(Boolean).join(' · ')
      const actions = [
        !withheld && { label: t('edit'), run: () => select('revise') },
        !withheld && rule.canChangeUsage && { label: onDemand ? t('switchProactive') : t('switchOnDemand'), run: () => action('usage') },
        { label: t('withdraw'), run: () => select('forget'), danger: true },
      ].filter(Boolean)
      const editing = panel?.op === 'revise'
      return h('li', { className: 'dpm-row', [withheld ? 'data-invalid-memory' : 'data-memory-rule']: rule.id },
        h('div', { className: 'dpm-memory-head' },
          h('button', { ref: disclosure, type: 'button', className: 'dpm-row-toggle', onClick: toggle,
            'aria-label': title, 'aria-describedby': detailsId + '-meta',
            'aria-expanded': expanded, 'aria-controls': expanded ? detailsId : undefined, 'aria-disabled': busy || undefined },
            h('span', { className: 'dpm-row-copy' },
              h('span', { className: 'dpm-text' }, highlight(title, query)),
              h('span', { id: detailsId + '-meta', className: 'dpm-meta dpm-scope-meta' },
                h(ScopeLabel, { scope, projectName }), meta && ' · ', meta))),
          !readOnly && h(RowMenu, { disabled: busy || Boolean(panel), actions, trigger: menuTrigger })),
        expanded && h('div', { id: detailsId, className: 'dpm-row-detail',
          onKeyDown: event => {
            if (!panel || event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            if (!busy) cancel()
          } },
          editing ? h('form', { className: 'dpm-editor', onSubmit: e => {
            e.preventDefault()
            if (draft.trim() && draft.trim() !== rule.action) void action('revise')
          } },
            label(t('content'), h('textarea', { value: draft, required: true, maxLength: 4096,
              'aria-describedby': showFactTopic ? detailsId + '-meta' : undefined,
              autoFocus: true, readOnly: readOnly || busy, onChange: e => setDraft(e.target.value) })),
            h('div', { className: 'dpm-actions' },
              h('button', { type: 'button', onClick: cancel, disabled: busy }, t('cancel')),
              h('button', { type: 'submit', className: 'dpm-primary',
                disabled: busy || stale || readOnly || !draft.trim() || draft.trim() === rule.action }, t('saveEdit')))) :
            h(React.Fragment, null,
              panel?.op === 'forget' && h('div', { className: 'dpm-row-confirm', role: 'group', 'aria-describedby': detailsId + '-confirm' },
                h('p', { id: detailsId + '-confirm' }, t(rule.scope === 'profile' ? 'withdraw.global' : 'withdraw.project')),
                h('div', { className: 'dpm-actions' },
                  h('button', { type: 'button', autoFocus: true, disabled: busy, onClick: cancel }, t('cancel')),
                  h('button', { type: 'button', className: 'dpm-danger', disabled: readOnly || busy || stale,
                    onClick: () => action('forget') }, t('withdraw.confirm')))),
              withheld ? h(React.Fragment, null,
                rule.quote && h(React.Fragment, null, h('strong', null, t('source.savedExcerpt')), h('blockquote', null, rule.quote)),
                rule.time != null && h('p', { className: 'dpm-muted' }, new Date(rule.time).toLocaleString(t('language')))) :
                h(RuleDetail, { data: { ...rule, ...source?.result }, ctl, onRead: updateSource,
                  sourceError: source?.error, sourceLoading: !source }),
              h(UsageSummary, { rule, memoryEnabled, withheld, ctl,
                sourceRevisions: !withheld && scope === 'profile' ? source?.result?.sourceRevisions : undefined })),
          (stale || error) && h('p', { role: 'alert' }, stale ? t('error.conflict') : error)))
    }
    function Section({ title, label = title, items, count = items.length, render }) {
      const [limit, setLimit] = useState(50)
      if (!items.length) return null
      return h('section', { className: title ? 'dpm-section' : undefined, 'aria-label': label },
        title && h('div', { className: 'dpm-section-head' }, h('h4', null, title), h('small', null, count)),
        h('ul', null, items.slice(0, limit).map(render)),
        items.length > limit && h('button', { type: 'button', onClick: () => setLimit(limit + 50) },
          t('records.showMore', { count: Math.min(50, items.length - limit) })))
    }
    // Search hits are marked in place, so a long rule stays readable in context.
    function highlight(text, query) {
      const value = String(text ?? '')
      const words = [...new Set(String(query || '').trim().split(/\s+/).filter(Boolean))]
        .sort((a, b) => b.length - a.length).slice(0, 8)
      if (!words.length) return value
      const pattern = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      return value.split(new RegExp('(' + pattern + ')', 'gi')).map((part, index) => index % 2
        ? h('mark', { key: index, className: 'dpm-mark' }, part)
        : part)
    }
    const shortcutKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
      ? '⌘K' : 'Ctrl K'
    function SettingRow({ as = 'div', title, description, descriptionId, note, saving, children }) {
      return h(as, { className: 'dpm-setting-row' },
        h('span', { className: 'dpm-setting-copy' },
          h('span', { className: 'dpm-setting-title' }, title,
            saving && h('small', { className: 'dpm-setting-saving' }, t('settings.saving'))),
          h('span', { className: 'dpm-setting-desc', id: descriptionId }, description),
          note && h('span', { className: 'dpm-setting-note', id: descriptionId + '-note' }, memoryIcon('clock'), note)),
        children)
    }
    function SettingSwitch({ title, description, note, checked, disabled, busy, saving, onChange }) {
      const descriptionId = React.useId()
      return h(SettingRow, { title, description, descriptionId, note, saving },
        h('span', { className: 'dpm-switch-control' },
          h('input', { className: 'dpm-switch', type: 'checkbox', role: 'switch', 'aria-label': title,
            'aria-describedby': note ? descriptionId + ' ' + descriptionId + '-note' : descriptionId,
            'aria-disabled': busy || undefined, checked, disabled, onChange: event => onChange(event.target.checked) }),
          h('span', { className: 'dpm-switch-track', 'aria-hidden': true })))
    }
    const consolidationOutcomes = {
      duplicate: 'consolidation.duplicate', distinct: 'consolidation.distinct',
      stale: 'consolidation.stale', failed: 'consolidation.failed',
    }
    function ProfileSwitches({ ctl }) {
      const settings = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      const state = settings.consolidation
      const [pending, setPending] = useState(null)
      const writing = React.useRef(false)
      const [error, setError] = useState(null)
      async function change(method, enabled) {
        const before = ctl.getSnapshot()
        if (writing.current || !before.ready || before.readOnly || (method === 'set-consolidation' && !before.memoryEnabled)) return
        writing.current = true
        setPending({ method, enabled })
        setError(null)
        try {
          const updated = await ctl.call(method, { enabled })
          // A newer observation can arrive while the write response is in flight.
          const current = ctl.getSnapshot()
          ctl.refreshIfObserved(current === before || current.version === updated.version ? updated : undefined)
        } catch (e) {
          setError({ method, cause: e })
          ctl.refreshIfObserved()
        } finally {
          writing.current = false
          setPending(null)
        }
      }
      if (!settings.ready) return settings.error
        ? h('p', { role: 'alert' }, settings.error)
        : h('p', { className: 'dpm-muted', role: 'status' }, t('settings.loading'))
      const savingMemory = pending?.method === 'set-memory-enabled'
      const savingReview = pending?.method === 'set-consolidation'
      const memoryEnabled = savingMemory ? pending.enabled : settings.memoryEnabled
      const reviewEnabled = savingReview ? pending.enabled : state.enabled
      const last = state.lastRun
      const formatTime = at => new Date(at).toLocaleString(document.documentElement.lang, {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      })
      let note
      if (memoryEnabled && reviewEnabled) {
        if (last) note = t('consolidation.last', { date: formatTime(last.at), outcome: t(consolidationOutcomes[last.outcome]) })
        else if (state.lastScanAt) note = t('consolidation.scan', { date: formatTime(state.lastScanAt) })
        else note = t('consolidation.wait')
      }
      const description = memoryEnabled ? t('consolidation.description')
        : t(reviewEnabled ? 'consolidation.paused' : 'consolidation.enableFirst')
      return h('div', { className: 'dpm-preferences', role: 'group', 'aria-label': t('settings.group'), 'aria-busy': Boolean(pending) },
        h(SettingSwitch, { title: t('settings.enable'), description: t(memoryEnabled ? 'settings.description' : 'settings.off'),
          checked: memoryEnabled, disabled: settings.readOnly, busy: Boolean(pending), saving: savingMemory,
          onChange: enabled => change('set-memory-enabled', enabled) }),
        h(SettingSwitch, { title: t('consolidation.title'), description, note, checked: reviewEnabled,
          disabled: settings.readOnly || !memoryEnabled, busy: Boolean(pending), saving: savingReview,
          onChange: enabled => change('set-consolidation', enabled) }),
        settings.readOnly && h('p', { className: 'dpm-setting-feedback' }, t('settings.readOnly')),
        error && h('p', { className: 'dpm-setting-feedback', role: 'alert' }, t('settings.saveFailed', {
          setting: t(error.method === 'set-memory-enabled' ? 'settings.enable' : 'consolidation.title'), reason: uiError(error.cause),
        })))
    }
    function SuggestionRow({ pair, scope, projectName, decide, readOnly }) {
      const [keep, choose] = useState('')
      const [busy, setBusy] = useState(false)
      const name = React.useId()
      async function submit(keepId) {
        if (busy) return
        setBusy(true)
        try { await decide(pair, keepId) }
        finally { setBusy(false) }
      }
      return h('li', { className: 'dpm-pending' },
        h('p', { className: 'dpm-meta' }, h(ScopeLabel, { scope, projectName })),
        h('div', { className: 'dpm-comparison', role: 'radiogroup', 'aria-label': t('consolidation.select') },
          [pair.left, pair.right].map(rule => h('label', { key: rule.id },
            h('input', { type: 'radio', name, value: rule.id, checked: keep === rule.id, disabled: readOnly || busy,
              onChange: () => choose(rule.id) }),
            h('span', { className: 'dpm-row-copy' },
              h('strong', { className: 'dpm-text' }, [subjectLabel(rule.subject), rule.topic].filter(Boolean).join(' · ')),
              h('span', { className: 'dpm-text' }, rule.action),
              h('span', { className: 'dpm-meta' }, [rule.usage === 'proactive' ? t('usage.proactive') : t('usage.onDemand'),
                rule.when && t('consolidation.when', { text: rule.when }), rule.exceptions && t('consolidation.exception', { text: rule.exceptions }), ...rule.paths].filter(Boolean).join(' · ')))))),
        h('div', { style: actionStyle },
          h('button', { type: 'button', disabled: !keep || readOnly || busy, onClick: () => submit(keep) }, t('consolidation.keepOne')),
          h('button', { type: 'button', disabled: readOnly || busy, onClick: () => submit(null) }, t('consolidation.keepBoth'))))
    }
    function useManagerResults(targets, controllerFor, live, text) {
      const [reply, setReply] = useState()
      const [version, setVersion] = useState(0)
      const reload = React.useCallback(() => setVersion(v => v + 1), [])
      // Keep a row's source, review and mutations on the same authorized session as its list.
      const targetKey = JSON.stringify(targets)
      const owners = React.useMemo(() => JSON.parse(targetKey).map(target => {
        const { root, cwd, projectKey } = target.context
        const expectedContext = { root, cwd, projectKey }
        const session = controllerFor(target.sessionId)
        return { ...target, key: JSON.stringify([target.scope, target.sessionId, expectedContext]), ctl: {
          call: (method, payload, signal) => session.call(method, { ...payload, scope: target.scope, expectedContext }, signal),
          refresh() { session.refreshIfObserved(); reload() },
        } }
      }), [targetKey, controllerFor, reload])
      const locale = t('language')
      // Locale renews server-translated results in place. Rows from the same authorized
      // scope, filter and page keep their focus, disclosure and unsaved edit state.
      const key = JSON.stringify([targetKey, text])
      const [selection, setSelection] = useState({ key, page: 0 })
      const page = selection.key === key ? selection.page : 0
      const pageSize = 50
      const resultKey = JSON.stringify([key, page])
      const previousSizes = React.useRef({ key, values: new Map() })
      const refreshOnLease = React.useRef(null)
      useEffect(() => {
        const abort = new AbortController()
        const words = text.normalize('NFKC').toLocaleLowerCase().split(/\s+/u)
        if (previousSizes.current.key !== key) previousSizes.current = { key, values: new Map() }
        const sizes = previousSizes.current.values
        const received = new Map()
        let running = false
        function windowAt(base, total = Infinity) {
          const start = Math.max(0, Math.min(total, page * pageSize - base))
          const end = Math.max(0, Math.min(total, (page + 1) * pageSize - base))
          return { offset: start, limit: end - start }
        }
        async function load(owner, window) {
          const previous = received.get(owner.key)
          try {
            const lease = previous?.offset === window.offset && previous.limit === window.limit ? previous.lease : undefined
            const data = await owner.ctl.call('manage', { op: text && !owner.pendingOnly ? 'search' : 'list', details: true,
              args: { query: text, locale }, page: owner.pendingOnly ? { offset: 0, limit: 0 } : window, lease }, abort.signal)
            if (data.unchanged && previous) return previous
            const pending = data.proposals.filter(p => {
              if (p.state !== 'pending') return false
              const fields = [t('section.pending'), t('scope.project'), owner.projectName,
                ...p.items.flatMap(item => [item.action, item.when, item.user_quote])]
              const searchable = fields.join(' ').normalize('NFKC').toLocaleLowerCase()
              return words.every(word => searchable.includes(word))
            })
            const result = { ...owner, ...window, lease: data.lease, total: owner.pendingOnly ? 0 : data.total,
              rows: data.result.rules, invalid: data.result.needs_review, pending,
              suggestions: owner.pendingOnly ? [] : data.suggestions, reviewRules: data.reviewRules,
              readOnly: data.readOnly, memoryEnabled: data.memoryEnabled }
            received.set(owner.key, result)
            return result
          } catch (e) {
            received.delete(owner.key)
            return { ...owner, total: 0, error: uiError(e) }
          }
        }
        async function refresh() {
          if (running) return
          running = true
          try {
            let base = 0
            let complete = true
            // Projects after this page return counts and review queues only. Counts can change
            // between requests, so correct a later project's window before displaying its rows.
            for (let i = 0; i < owners.length && !abort.signal.aborted; i += 4) {
              let estimated = base
              const results = await Promise.all(owners.slice(i, i + 4).map(owner => {
                const size = sizes.get(owner.key)
                const window = windowAt(estimated, size)
                estimated += size ?? 0
                return load(owner, window)
              }))
              const batch = new Map()
              for (let j = 0; j < results.length && !abort.signal.aborted; j++) {
                const owner = owners[i + j]
                let entry = results[j]
                let window = windowAt(base, entry.total)
                if (window.limit && (window.offset < entry.offset || window.offset + window.limit > entry.offset + entry.limit)) {
                  entry = await load(owner, window)
                  window = windowAt(base, entry.total)
                }
                sizes.set(owner.key, entry.total)
                base += entry.total
                if (!entry.error) {
                  const begin = Math.max(0, window.offset - entry.offset)
                  const end = begin + window.limit
                  batch.set(owner.key, { ...entry, rows: entry.rows.slice(begin, end),
                    invalid: entry.invalid.slice(Math.max(0, begin - entry.rows.length), Math.max(0, end - entry.rows.length)) })
                } else {
                  complete = false
                  batch.set(owner.key, entry)
                }
              }
              if (!abort.signal.aborted) setReply(previous => {
                const entries = new Map(previous?.key === resultKey ? previous.entries : [])
                for (const [id, entry] of batch) entries.set(id, entry)
                return { key: resultKey, entries }
              })
            }
            if (complete && !abort.signal.aborted && page && page * pageSize >= base)
              setSelection({ key, page: Math.max(0, Math.ceil(base / pageSize) - 1) })
          } finally { running = false }
        }
        const timer = setTimeout(() => { refreshOnLease.current = refresh; void refresh() }, text ? 140 : 0)
        return () => { clearTimeout(timer); refreshOnLease.current = null; abort.abort() }
      }, [owners, key, resultKey, page, locale, text, version])
      useEffect(() => { void refreshOnLease.current?.() }, [live])
      const entries = reply?.key === resultKey ? reply.entries : new Map()
      const groups = owners.map(owner => entries.get(owner.key)).filter(Boolean)
      const pages = Math.ceil(groups.reduce((sum, group) => sum + group.total, 0) / pageSize)
      return { groups, page, pages, selectPage: page => setSelection({ key, page }),
        loading: entries.size < owners.length, reload }
    }
    function ManagerList({ scope, text, view, clearSearch, incomplete, retry, children }) {
      const { groups, loading } = view
      const [status, announce] = useState('')
      useEffect(() => { announce('') }, [text])
      useEffect(() => {
        if (!status) return
        const timer = setTimeout(() => announce(''), 4000)
        return () => clearTimeout(timer)
      }, [status])
      async function perform(owner, op, args) {
        const { result } = await owner.ctl.call('manage', { op, args })
        if (['conflict', 'not_found', 'unavailable', 'read_only'].includes(result?.status))
          throw Error(result.status)
        return result
      }
      async function decide(owner, pair, keepId) {
        const ref = ({ id, rev }) => ({ id, rev })
        const left = ref(pair.left), right = ref(pair.right)
        try {
          await owner.ctl.call('decide-consolidation', { root: owner.context.root, left, right,
            keep: keepId === null ? null : left.id === keepId ? left : right })
          announce(keepId === null ? t('consolidation.keptBoth') : t('consolidation.keptOne'))
        } catch (e) { announce(uiError(e)) }
        owner.ctl.refresh()
      }
      const errors = groups.filter(owner => owner.error)
      const available = groups.filter(owner => !owner.error)
      const items = field => available.flatMap(owner => owner[field].map(item => ({ owner, item })))
      const rows = items('rows'), invalid = items('invalid'), pending = items('pending'), suggestions = items('suggestions')
      function renderRule({ owner, item: rule }, withheld = false) {
        return h(ManageRow, { key: owner.key + rule.id, rule, withheld, scope: owner.scope, projectName: owner.projectName,
          ctl: owner.ctl, perform: (op, args) => perform(owner, op, args), reload: owner.ctl.refresh,
          readOnly: owner.readOnly, memoryEnabled: owner.memoryEnabled, renewal: owner, announce, query: text })
      }
      const noResults = !incomplete && !loading && !errors.length && !rows.length && !invalid.length && !pending.length && !suggestions.length
      const name = scope === 'profile' ? 'global' : scope
      return h('div', { className: 'dpm-manage' },
        children,
        h('div', { className: 'dpm-list' },
          errors.map(owner => h('p', { key: owner.key, role: 'alert' },
            t('scope.loadFailed', { name: owner.projectName || t('scope.global'), reason: owner.error }), ' ',
            h('button', { type: 'button', onClick: retry }, t('reload')))),
          loading && h('div', { className: 'dpm-loading', role: 'status' },
            h('span', { className: 'dpm-spinner', 'aria-hidden': true }), t('loading')),
          h(Section, { title: t('section.pending'), items: pending, count: pending.reduce((n, row) => n + row.item.items.length, 0),
            render: ({ owner, item: proposal }) => h('li', { className: 'dpm-pending', key: owner.key + proposal.id },
              h(Card, { ctl: owner.ctl, proposal, rules: owner.reviewRules, memoryEnabled: owner.memoryEnabled,
                scope: owner.scope, projectName: owner.projectName, query: text, readOnly: owner.readOnly, announce })) }),
          h(Section, { label: t('scope.' + name), items: rows, render: entry => renderRule(entry) }),
          h(Section, { title: t('section.duplicates'), items: suggestions, render: ({ owner, item: pair }) => h(SuggestionRow, {
            key: owner.key + pair.left.id + '@' + pair.left.rev + '/' + pair.right.id + '@' + pair.right.rev,
            pair, scope: owner.scope, projectName: owner.projectName, readOnly: owner.readOnly, decide: (p, keep) => decide(owner, p, keep) }) }),
          ['section.inactive', 'section.inapplicable'].map(key => h(Section, { key, title: t(key),
            items: invalid.filter(({ item }) => item.statusKey === key), render: entry => renderRule(entry, true) })),
          !loading && !incomplete && !errors.length && view.pages > 1 && h('nav', { className: 'dpm-pages', 'aria-label': t('records.pages') },
            h('button', { type: 'button', disabled: view.page === 0, onClick: () => view.selectPage(view.page - 1) }, t('records.previous')),
            h('span', { role: 'status' }, t('records.page', { page: view.page + 1, pages: view.pages })),
            h('button', { type: 'button', disabled: view.page + 1 >= view.pages, onClick: () => view.selectPage(view.page + 1) }, t('records.next'))),
          noResults && h('div', { className: 'dpm-empty', role: 'status' },
            h('span', { className: 'dpm-empty-icon' }, memoryIcon(text ? 'search' : name)),
            h('strong', { className: 'dpm-empty-title' }, t(text ? 'empty.results' : 'empty.' + name)),
            (text || (name !== 'all' && available.some(owner => owner.memoryEnabled))) && h('p', { className: 'dpm-empty-copy' },
              t(text ? 'empty.searchHint' : 'empty.' + name + 'Hint')),
            text && h('button', { type: 'button', className: 'dpm-empty-action', onClick: clearSearch }, t('empty.clear')))),
        status && h('div', { className: 'dpm-toast', role: 'status', 'aria-live': 'polite' }, status))
    }
    function folderName(path) {
      return path?.split(/[/\\]/).filter(Boolean).pop() || path
    }
    // The host checks session visibility before returning a directory. Resolve only
    // while the settings page is mounted, in small batches, and abort on exit.
    function useDirectory(choices, controllerFor, retry) {
      const [directory, setDirectory] = useState()
      const key = JSON.stringify(choices.map(s => [s.id, s.cwd]).sort(([a], [b]) => a.localeCompare(b)))
      useEffect(() => {
        const abort = new AbortController()
        const sessions = JSON.parse(key)
        const contexts = new Map()
        let incomplete = false
        async function load() {
          for (let i = 0; i < sessions.length && !abort.signal.aborted; i += 6) {
            await Promise.all(sessions.slice(i, i + 6).map(async ([id]) => {
              try {
                const ctx = await controllerFor(id).call('context', { includePending: true }, abort.signal)
                contexts.set(id, ctx)
              } catch (error) {
                // Closed and inaccessible sessions are intentionally absent from the picker.
                if (error.code !== 'unavailable') incomplete = true
              }
            }))
          }
          if (!abort.signal.aborted) setDirectory({ key, retry, contexts, incomplete })
        }
        void load()
        return () => abort.abort()
      }, [key, controllerFor, retry])
      return directory?.key === key && directory.retry === retry ? directory : null
    }
    function ProjectSessions({ sessions, selected, onSelect }) {
      if (sessions.length < 2) return null
      return h(SettingRow, { as: 'label', title: t('scope.session'), description: t('scope.sessionDescription') },
        h('span', { className: 'dpm-picker' }, h('select', { value: selected, 'aria-label': t('scope.session'),
          onChange: e => onSelect(e.target.value) }, sessions.map(({ session, context }) => h('option', { key: session.id, value: session.id },
          session.displayTitle || session.title || session.id,
          context.root !== context.cwd ? ' · ' + context.cwd : '',
          context.readOnly ? ' · ' + t('scope.readOnly') : '')))))
    }
    function ScopeBrowser({ choices, controllerFor, reviewTarget }) {
      const [openedFrom] = useState(() => (choices.find(s => s.retainedBy?.mainView) || choices[0]).id)
      const [selected, setSelected] = useState(() => reviewTarget
        ? { scope: 'project', sessionId: reviewTarget.sessionId, root: reviewTarget.root, projectKey: reviewTarget.projectKey }
        : { scope: 'all' })
      const focusReview = React.useRef(reviewTarget?.id)
      const preferredSessions = React.useRef(new Map())
      const [retry, setRetry] = useState(0)
      const directory = useDirectory(choices, controllerFor, retry)
      const origin = choices.find(s => s.id === openedFrom) || choices[0]
      const reader = directory && !directory.contexts.has(origin.id) ? choices.find(s => directory.contexts.has(s.id)) || origin : origin
      const chosen = choices.find(s => s.id === selected.sessionId) || reader
      const ctl = controllerFor(chosen.id)
      const live = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot)
      const context = live.context
      const { scope, root: selectedRoot } = selected
      const listKey = JSON.stringify([scope, selectedRoot, chosen.id, context?.root, context?.cwd, context?.projectKey])
      const [search, setSearch] = useState(null)
      const searchInput = React.useRef(null)
      const query = search?.key === listKey ? search.value : ''
      function clearSearch() {
        setSearch(null)
        searchInput.current?.focus()
      }
      const projects = new Map()
      const domains = new Map()
      for (const session of choices) {
        const ctx = session.id === chosen.id ? context : directory?.contexts.get(session.id)
        if (!ctx?.root) continue
        for (const [map, key] of [[projects, ctx.root], [domains, ctx.projectKey || ctx.root]]) {
          if (!map.has(key)) map.set(key, [])
          map.get(key).push({ session, context: ctx })
        }
      }
      const roots = [...projects.keys()].sort((a, b) => folderName(a).localeCompare(folderName(b)) || a.localeCompare(b))
      const nameCounts = new Map()
      for (const root of roots) nameCounts.set(folderName(root), (nameCounts.get(folderName(root)) || 0) + 1)
      const projectName = root => nameCounts.get(folderName(root)) > 1 ? root : folderName(root)
      function representative(group) {
        const ctx = group[0].context
        const id = preferredSessions.current.get(ctx.projectKey || ctx.root)
        return group.find(entry => entry.session.id === id) || group.find(entry => entry.session.id === origin.id) || group[0]
      }
      function chooseSession(root, sessionId) {
        const entry = projects.get(root)?.find(e => e.session.id === sessionId)
        if (!entry) return
        preferredSessions.current.set(entry.context.projectKey || root, sessionId)
        setSearch(null)
        setSelected({ scope: 'project', root, sessionId, projectKey: entry.context.projectKey })
      }
      const name = scope === 'profile' ? 'global' : scope
      const projectHeading = t('scope.project')
      const scopePicker = h('span', { className: 'dpm-picker' }, memoryIcon(name),
        h('select', { className: 'dpm-scope-select', 'aria-label': t('scope'), title: selectedRoot || t('scope.' + name),
          value: selectedRoot || (scope === 'all' ? 'all' : ''),
          onKeyDown: event => {
            // Give an open native picker the first Escape before the settings dialog.
            if (event.key === 'Escape' && CSS.supports('selector(select:open)') && event.currentTarget.matches(':open'))
              event.stopPropagation()
          },
          onChange: event => {
            const value = event.target.value
            if (projects.has(value)) chooseSession(value, representative(projects.get(value)).session.id)
            else { setSearch(null); setSelected({ scope: value === 'all' ? 'all' : 'profile' }) }
          } },
          h('button', { type: 'button', 'aria-hidden': true }, h('selectedcontent')),
          h('option', { value: 'all' }, t('scope.all')),
          h('hr', { 'aria-hidden': true }),
          h('option', { value: '' }, t('scope.global')),
          (roots.length > 0 || selectedRoot) && h('optgroup', { label: projectHeading, 'aria-label': projectHeading },
            h('legend', { 'aria-hidden': true }, projectHeading),
            selectedRoot && !projects.has(selectedRoot) && h('option', { value: selectedRoot, disabled: true }, selectedRoot),
            roots.map(root => h('option', { key: root, value: root }, projectName(root))))))

      const scopeChanged = scope === 'project' && (selectedRoot !== context?.root || selected.sessionId !== chosen.id
        || selected.projectKey !== context?.projectKey)
      const searchable = Boolean(live.ready && !live.error && context && !scopeChanged && (scope !== 'all' || directory))
      const targets = []
      function add(scope, sessionId, ctx, pendingOnly = false) {
        const { root, cwd, projectKey, readOnly } = ctx
        targets.push({ scope, sessionId, pendingOnly, projectName: scope === 'project' ? projectName(root) : null,
          context: { root, cwd, projectKey, readOnly } })
      }
      if (searchable) {
        if (scope !== 'project') add('profile', chosen.id, context)
        if (scope === 'project') add('project', chosen.id, context)
        if (scope === 'all') {
          const byRoot = new Map([...domains.values()].map(group => {
            const entry = representative(group)
            return [entry.context.root, entry]
          }))
          const listed = new Set()
          for (const root of roots) {
            const entry = byRoot.get(root)
            if (entry) {
              add('project', entry.session.id, entry.context)
              listed.add(entry.session.id)
            }
          }
          // Saved entries are shared by a project. A pending decision belongs to its source session.
          for (const [sessionId, ctx] of directory.contexts) {
            if (ctx.hasPending && !listed.has(sessionId)) add('project', sessionId, ctx, true)
          }
        }
      }
      const text = query.trim()
      const view = useManagerResults(targets, controllerFor, live, text)
      useEffect(() => {
        if (!focusReview.current || !searchable || view.loading) return
        const card = document.querySelector('.dpm-settings [data-memory-card="' + CSS.escape(focusReview.current) + '"]')
        if (card) card.focus()
        focusReview.current = undefined
      }, [searchable, view.loading, view.groups])
      const incomplete = scope === 'all' && directory?.incomplete
      const countsReady = searchable && !incomplete && !view.loading && view.groups.every(group => !group.error)
      const savedCount = countsReady ? view.groups.reduce((n, g) => n + g.total, 0) : 0
      const resultCount = countsReady ? view.groups.reduce((n, g) => g.pending.reduce((total, proposal) => total + proposal.items.length, n), savedCount) : 0
      function retryLoad() {
        setRetry(v => v + 1)
        ctl.refresh()
        view.reload()
      }
      let content
      if (live.error) {
        content = h('p', { role: 'alert' }, live.error, ' ', h('button', { type: 'button', onClick: retryLoad }, t('reload')))
      } else if (!live.ready || (scope === 'all' && !directory)) {
        content = h('p', { className: 'dpm-muted', role: 'status' }, t('loading'))
      } else if (!context) {
        content = h('p', { role: 'status' }, t('scope.unavailable'))
      } else if (scopeChanged) {
        content = h('p', { role: 'status' }, t('scope.changed'))
      } else {
        content = h(ManagerList, { key: listKey, scope, text, view, clearSearch, incomplete, retry: retryLoad },
          incomplete && h('p', { role: 'alert' }, t('scope.incomplete'), ' ',
            h('button', { type: 'button', onClick: retryLoad }, t('reload'))),
          scope === 'project' && h(ProjectSessions, { sessions: projects.get(selectedRoot) || [], selected: chosen.id,
            onSelect: sessionId => chooseSession(selectedRoot, sessionId) }),
          scope !== 'all' && context.readOnly && h('p', { className: 'dpm-muted', role: 'status' }, t('scope.readOnlyNotice')))
      }
      return h('div', { className: 'dpm-records-card' },
        h('div', { className: 'dpm-records-toolbar', role: 'search', 'aria-label': t('records') },
          scopePicker,
          h('span', { className: 'dpm-records-count', 'data-memory-count': true, 'aria-live': 'polite', 'aria-atomic': true },
            countsReady && (text
              ? t(resultCount === 1 ? 'records.foundOne' : 'records.foundMany', { count: resultCount })
              : t('records.savedCount', { count: savedCount }))),
          h('div', { className: 'dpm-search-wrap' }, memoryIcon('search'),
            h('input', { className: 'dpm-search', type: 'search', ref: searchInput,
              'aria-label': t('search'), placeholder: t('search'), disabled: !searchable,
              value: query, maxLength: 2048, onChange: e => setSearch({ key: listKey, value: e.target.value }) }),
            !query && searchable && h('kbd', { className: 'dpm-kbd', 'aria-hidden': true }, shortcutKey),
            query && h('button', { className: 'dpm-clear-search', type: 'button', 'aria-label': t('search.clear'),
              onClick: clearSearch }, memoryIcon('close')))),
        content)
    }
    function MemorySettings({ useSessions, controllerFor, settings, close }) {
      const list = useSessions(state => state)
      const [reviewTarget] = useState(() => requestedReview)
      useEffect(() => { requestedReview = undefined }, [])
      const page = React.useRef(null)
      useEffect(() => {
        const dialog = page.current.closest('[role="dialog"]')
        function focusSearch(event) {
          if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
          const input = page.current.querySelector('.dpm-search:not(:disabled)')
          if (!input) return
          event.preventDefault()
          input.focus()
          input.select()
        }
        dialog?.addEventListener('keydown', focusSearch)
        return () => dialog?.removeEventListener('keydown', focusSearch)
      }, [])
      const choices = list.ids.map(id => list.byId[id])
        .filter(session => session && session.origin !== 'subagent')
        .sort((a, b) => b.updatedAt - a.updatedAt)
      return h('div', { className: 'dpm-settings', ref: page },
        h('style', null, managerCss),
        h('div', { className: 'dpm-manager' }, h(ProfileSwitches, { ctl: settings }),
          h('section', { className: 'dpm-pane', 'aria-label': t('records') }, choices.length ?
            h(CloseSettings.Provider, { value: close }, h(ScopeBrowser, { choices, controllerFor, reviewTarget }))
            : h('p', { className: 'dpm-muted', role: 'status' }, list.phase === 'pending'
              ? t('sessions.loading') : t('sessions.empty')))))
    }
    function MemorySettingsIcon({ size }) {
      const crossing = React.useId()
      // Match the packaged memory-icon.svg while inheriting the menu text color.
      return h('svg', { width: size, height: size, viewBox: '0 0 128 128', 'aria-hidden': true },
        h('defs', null, h('mask', { id: crossing, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 128, height: 128 },
          h('rect', { width: 128, height: 128, fill: 'white' }),
          h('path', { d: 'M58 68.67 70 51.33', fill: 'none', stroke: 'black', strokeWidth: 16 }))),
        h('g', { mask: 'url(#' + crossing + ')' },
          h('path', { d: 'M21.7 81.4v14.1q0 .8.7.3l17.4-12.3z M106.3 81.4v14.1q0 .8-.7.3L88.2 83.5z', fill: 'currentColor' }),
          h('path', { d: 'M64 60 54 45.6Q49.5 39 41.2 39H28.5C18.5 39 12 46 12 56v8c0 10 6.7 17 17 17h12.2c6.2 0 9.7-2.5 13.8-8l18-26c4.1-5.5 7.6-8 13.8-8H99c10.3 0 17 7 17 17v8c0 10-6.5 17-16.5 17H86.8q-8.3 0-12.8-6.6L64 60Z',
            fill: 'none', stroke: 'currentColor', strokeWidth: 11.5, strokeLinejoin: 'round' })),
        h('path', { d: 'M55 73 73 47', fill: 'none', stroke: 'currentColor', strokeWidth: 11.5 }))
    }
    const sessions = new Map()
    const settings = controller(ctx.connection)
    // A session shares one live projection across its hint and turn receipts.
    // DSH may retain the injected binding after its component unmounts.
    function controllerFor(sessionId) {
      let ctl = sessions.get(sessionId)?.deref()
      if (!ctl) {
        for (const [key, ref] of sessions) if (!ref.deref()) sessions.delete(key)
        ctl = controller(ctx.connection, sessionId)
        sessions.set(sessionId, new WeakRef(ctl))
      }
      return ctl
    }
    const inject = sessionId => ({ ctl: controllerFor(sessionId), sessionId })
    for (const [name, id, component] of [
      ['conversation.chat.turnTail', 'dsh-memory-bond/review', Tail],
      ['conversation.session.header.utilities', 'dsh-memory-bond/inbox', Inbox],
    ]) ctx.slots.inject(name, () => ctx.slots.register({ name, id, inject, locale: section }, component))
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: section, order: 30, label: () => t('nav'), locale: section,
      inject: () => ({ controllerFor, settings }),
    }, MemorySettings))
    ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
      name: 'settings.section.icon', id: section,
    }, MemorySettingsIcon))
  }
}
