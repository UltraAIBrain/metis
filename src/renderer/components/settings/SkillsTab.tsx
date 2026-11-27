import { useEffect, useState } from 'react'
import type { SkillDetail, SkillInfo } from '@shared/types'

/**
 * 技能管理：查看 / 新建 / 编辑 / 删除 ~/.metis/skills/<id>/SKILL.md。
 * 与 agent 的 skills 工具读写同一批文件——模型写的技能在这里可改可删，
 * 你手写的技能模型也能直接用（frontmatter 格式两边完全一致）。
 */

const MAX_BODY_CHARS = 12_000
const ID_HINT = '小写字母/数字开头，可含连字符，2–40 字符（如 release-checklist）'

function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString()
}

export function SkillsTab(): JSX.Element {
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // creating = 新建表单；editing = 编辑中的技能全文
  const [creating, setCreating] = useState(false)
  const [newId, setNewId] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [editing, setEditing] = useState<SkillDetail | null>(null)
  const [dirtyBody, setDirtyBody] = useState('')
  const [dirtyDesc, setDirtyDesc] = useState('')
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const reload = async (): Promise<void> => {
    try {
      setSkills(await window.metis.listSkills())
    } catch (err) {
      setError((err as Error).message)
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  const openEditor = async (id: string): Promise<void> => {
    setError(null)
    try {
      const detail = await window.metis.readSkill(id)
      setEditing(detail)
      setDirtyBody(detail.body)
      setDirtyDesc(detail.description)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const create = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const id = newId.trim()
      // 先按空正文创建，再直接进编辑器——避免"描述有了正文还空着"的半成品留在列表里
      await window.metis.writeSkill(id, newDesc.trim() || '（待补充：适用场景）', '')
      setCreating(false)
      setNewId('')
      setNewDesc('')
      await reload()
      await openEditor(id)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!editing || busy) return
    setBusy(true)
    setError(null)
    try {
      await window.metis.writeSkill(editing.id, dirtyDesc.trim(), dirtyBody.trim())
      setEditing(null)
      await reload()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      setSkills(await window.metis.deleteSkill(id))
      if (editing?.id === id) setEditing(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setConfirmDelete(null)
      setBusy(false)
    }
  }

  const idValid = /^[a-z0-9][a-z0-9-]{1,39}$/.test(newId.trim())
  const overLimit = dirtyBody.length > MAX_BODY_CHARS

  /* ---------- 编辑器 ---------- */
  if (editing) {
    return (
      <div className="field">
        <div className="skills-editor-head">
          <span>编辑技能：{editing.id}</span>
          <button
            className="dialog-close"
            type="button"
            onClick={() => setEditing(null)}
            title="返回列表"
            aria-label="返回技能列表"
          >
            ×
          </button>
        </div>
        <label className="skills-editor-label">描述（一句话说明适用场景；模型按它决定何时套用）</label>
        <input
          type="text"
          value={dirtyDesc}
          onChange={(e) => setDirtyDesc(e.target.value)}
          placeholder="例如：发布前的完整检查清单"
        />
        <label className="skills-editor-label">
          正文（markdown 步骤、命令与坑；{dirtyBody.length}/{MAX_BODY_CHARS} 字符）
        </label>
        <textarea
          className="skills-editor-body"
          value={dirtyBody}
          onChange={(e) => setDirtyBody(e.target.value)}
          rows={16}
          spellCheck={false}
          placeholder={'第一步…\n第二步…\n注意：…'}
        />
        {overLimit && <div className="plugin-error">正文超过 {MAX_BODY_CHARS} 字符上限，请精简后保存。</div>}
        {error && <div className="plugin-error">{error}</div>}
        <div className="plugin-actions">
          <button className="btn-primary" type="button" disabled={busy || overLimit || !dirtyDesc.trim()} onClick={() => void save()}>
            {busy ? '保存中…' : '保存'}
          </button>
          <button className="btn-ghost" type="button" onClick={() => setEditing(null)}>
            取消
          </button>
        </div>
      </div>
    )
  }

  /* ---------- 列表 + 新建 ---------- */
  return (
    <div className="field">
      <p className="field-hint">
        技能是模型沉淀的可复用过程（发布清单、环境搭建、排障套路），system prompt 只注入一行索引、正文按需读取。
        这里与模型共用同一批文件：模型写的你可以改，你写的模型也会用。
      </p>
      {error && <div className="plugin-error">{error}</div>}

      {skills.length ? (
        <div className="plugin-list">
          {skills.map((s) => (
            <div className="plugin-item" key={s.id}>
              <div className="plugin-head">
                <span className="plugin-name">{s.id}</span>
                <span className="plugin-ver">
                  {s.chars} 字 · {formatDate(s.updatedAt)}
                </span>
                <button className="link-btn" type="button" disabled={busy} onClick={() => void openEditor(s.id)}>
                  查看 / 编辑
                </button>
                {confirmDelete === s.id ? (
                  <>
                    <button className="link-btn danger" type="button" disabled={busy} onClick={() => void remove(s.id)}>
                      确认删除
                    </button>
                    <button className="link-btn" type="button" onClick={() => setConfirmDelete(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    className="link-btn danger"
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDelete(s.id)}
                    title="删除后模型将不再看到这个技能"
                  >
                    删除
                  </button>
                )}
              </div>
              <div className="plugin-desc">{s.description || '没有描述'}</div>
            </div>
          ))}
        </div>
      ) : (
        <p className="field-hint">
          还没有任何技能。可以直接新建，或在对话里让模型把可复用的过程沉淀成技能（它会调用 skills 工具）。
        </p>
      )}

      {creating ? (
        <div className="plugin-item skills-creating">
          <label className="skills-editor-label">技能 id（{ID_HINT}）</label>
          <input
            type="text"
            value={newId}
            onChange={(e) => setNewId(e.target.value)}
            placeholder="release-checklist"
            autoFocus
          />
          <label className="skills-editor-label">描述（适用场景）</label>
          <input
            type="text"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="发布前的完整检查清单"
          />
          {newId.trim() && !idValid && <div className="plugin-error">id 不合法：{ID_HINT}</div>}
          {error && <div className="plugin-error">{error}</div>}
          <div className="plugin-actions">
            <button className="btn-primary" type="button" disabled={busy || !idValid} onClick={() => void create()}>
              创建并编辑
            </button>
            <button
              className="btn-ghost"
              type="button"
              onClick={() => {
                setCreating(false)
                setError(null)
              }}
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <div className="plugin-actions">
          <button
            className="btn-primary"
            type="button"
            disabled={busy}
            onClick={() => {
              setError(null)
              setCreating(true)
            }}
          >
            新建技能
          </button>
        </div>
      )}
    </div>
  )
}
