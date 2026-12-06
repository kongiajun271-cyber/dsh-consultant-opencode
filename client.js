/**
 * Composer dock for the OpenCode advisor switch.
 *
 * One switch decides whether the agent consults the paid advisor on its own,
 * and one select decides which advisor model that consult uses. The switch
 * state lives in the host plugin (`index.js`), which also turns it into a
 * system-prompt section, so flipping it here changes agent behaviour on the
 * very next turn without a restart.
 */
window.__ModuleLoader__.load({
  id: 'dsh-opencode-advisor',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-opencode-advisor'
    const ROUTE = '/dsh-advisor/state.json'

    const EN = {
      label: 'Advisor',
      on: 'On',
      off: 'Off',
      model: 'Advisor model',
      hintOn: 'The agent consults this model before non-trivial changes. The advisor is read-only: you still execute every edit.',
      hintOff: 'Off: the advisor only runs when you explicitly ask for a second opinion.',
      loading: 'Advisor…',
      saveFailed: 'Could not save the switch state.',
    }
    const ZH = {
      label: '顾问',
      on: '开',
      off: '关',
      model: '顾问模型',
      hintOn: '开启后，代理在做较大改动前会先征求该模型意见。顾问只读，具体改动仍由代理执行。',
      hintOff: '已关闭：只有你明确要求“问顾问”时才会调用。',
      loading: '顾问…',
      saveFailed: '开关状态保存失败。',
    }

    const css = {
      wrap: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        minWidth: 0,
        fontSize: 11,
        lineHeight: 1.4,
        color: 'var(--dsw-alias-label-secondary)',
      },
      switchButton: (enabled) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '3px 8px 3px 6px',
        border: '1px solid ' + (enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'),
        borderRadius: 999,
        background: enabled ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent)' : 'transparent',
        color: enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
        lineHeight: 1.2,
        fontFamily: 'inherit',
        cursor: 'pointer',
        transition: 'background 120ms ease, border-color 120ms ease, color 120ms ease',
      }),
      track: (enabled) => ({
        position: 'relative',
        display: 'inline-block',
        width: 22,
        height: 12,
        borderRadius: 999,
        background: enabled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)',
        flex: '0 0 auto',
      }),
      knob: (enabled) => ({
        position: 'absolute',
        top: 2,
        left: enabled ? 12 : 2,
        width: 8,
        height: 8,
        borderRadius: '50%',
        background: enabled ? '#fff' : 'var(--dsw-alias-label-secondary)',
        transition: 'left 120ms ease',
      }),
      select: {
        maxWidth: 160,
        padding: '2px 4px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
        fontFamily: 'inherit',
        cursor: 'pointer',
      },
      sep: { flex: '0 0 auto' },
    }

    function createDock(t) {
      return function AdvisorDock() {
        const [state, setState] = React.useState(null)
        const [failed, setFailed] = React.useState(false)

        React.useEffect(() => {
          let stopped = false
          fetch(ROUTE, { cache: 'no-store', credentials: 'same-origin' })
            .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
            .then((data) => {
              if (!stopped) setState(data)
            })
            .catch(() => {
              if (!stopped) setState({ enabled: false, model: '', models: [] })
            })
          return () => {
            stopped = true
          }
        }, [])

        const update = async (patch) => {
          setFailed(false)
          try {
            const res = await fetch(ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(patch),
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (!res.ok) throw new Error(String(res.status))
            setState(await res.json())
          } catch {
            setFailed(true)
          }
        }

        if (state === null) {
          return h('div', { style: css.wrap }, h('span', null, t('loading')))
        }

        const enabled = state.enabled === true
        const models = Array.isArray(state.models) ? state.models : []
        const current = models.some((entry) => entry.id === state.model)
          ? state.model
          : models.length > 0
            ? models[0].id
            : ''

        return h('div', { style: css.wrap }, [
          h('button', {
            key: 'switch',
            type: 'button',
            role: 'switch',
            'aria-checked': enabled,
            title: enabled ? t('hintOn') : t('hintOff'),
            style: css.switchButton(enabled),
            onClick: () => update({ enabled: !enabled }),
          }, [
            h('span', { key: 'track', style: css.track(enabled) }, h('span', { key: 'knob', style: css.knob(enabled) })),
            h('span', { key: 'label' }, t('label') + ' ' + (enabled ? t('on') : t('off'))),
          ]),
          models.length === 0
            ? null
            : h('span', { key: 'sep', style: css.sep }, '·'),
          models.length === 0
            ? null
            : h('select', {
                key: 'model',
                style: css.select,
                title: t('model'),
                value: current,
                disabled: !enabled,
                onChange: (event) => update({ model: event.target.value }),
              }, models.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label || entry.id))),
          failed ? h('span', { key: 'failed', style: { color: 'var(--dsw-alias-state-warn, #f59e0b)' } }, t('saveFailed')) : null,
        ])
      }
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH, 'zh-CN': ZH }))
      const t = ctx.locale.bind(NS)
      const Dock = createDock(t)
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'advisor-toggle',
        order: 6,
        locale: NS,
      }, Dock))
    }

    return { apply, inject: ['slots', 'locale'] }
  },
})
