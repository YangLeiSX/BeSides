import { Children, isValidElement, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { copyText } from '../core/clipboard'
import { Icon } from './Icon'

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await copyText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch {
      // clipboard unavailable
    }
  }
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{lang || 'code'}</span>
        <button onClick={() => void copy()}>
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  )
}

function MarkdownCode({ className, children }: { className?: string; children?: ReactNode }) {
  if (className) return <code className={className}>{children}</code>
  return <code className="inline-code">{children}</code>
}

function MarkdownPre({ children }: { children?: ReactNode }) {
  const first = Children.toArray(children)[0]
  if (!isValidElement<{ className?: string; children?: ReactNode }>(first)) {
    return <pre>{children}</pre>
  }
  const className = first.props.className ?? ''
  const lang = /language-([\w-]+)/.exec(className)?.[1] ?? ''
  const code = String(first.props.children ?? '').replace(/\n$/, '')
  return <CodeBlock lang={lang} code={code} />
}

function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  )
}

export function RichText({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        // CJK-friendly emphasis/strikethrough rules: CommonMark leaves `**"引用"**文字`
        // literal because the closing `**` sits between punctuation and a CJK letter.
        // Single `~` in text such as "A~B 和 C~D" must stay literal; only
        // explicit `~~text~~` is treated as strikethrough (strikethrough plugin
        // takes singleTilde: false). Both plugins are imported from /parseOnly so
        // serialization-only mdast extensions stay out of the browser bundle.
        remarkPlugins={[
          remarkCjkFriendly,
          [remarkGfm, { singleTilde: false }],
          remarkMath,
          [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
        ]}
        rehypePlugins={[rehypeKatex]}
        components={{
          pre: MarkdownPre,
          code: MarkdownCode,
          table: MarkdownTable,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}
