import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RichText } from '../src/ui/RichText'

function render(text: string): string {
  return renderToStaticMarkup(createElement(RichText, { text }))
}

describe('RichText Markdown rendering', () => {
  it('parses bold whose closing ** follows a quote next to CJK text', () => {
    const html = render(
      '第二层更麻烦一点： **"不知道做了点什么"**这句话里，连"我今年确实做过的事"要打上"未确认"标签。',
    )
    expect(html).toContain('<strong>&quot;不知道做了点什么&quot;</strong>')
    expect(html).not.toContain('**')
  })

  it('parses bold ending with CJK brackets or punctuation before CJK text', () => {
    expect(render('这是**「引用」**后面紧贴汉字。')).toContain('<strong>「引用」</strong>')
    expect(render('结论是**这样。**然后继续')).toContain('<strong>这样。</strong>')
  })

  it('keeps a single tilde literal and only parses explicit ~~strikethrough~~', () => {
    const html = render('范围 A~B 和 C~D，~~删除~~文字')
    expect(html).toContain('A~B 和 C~D')
    expect(html).toContain('<del>删除</del>')
  })

  it('still handles inline math, tables and ordinary emphasis', () => {
    const html = render('公式 $a*b*c$ 和 **加粗**文字\n\n| a | b |\n| - | - |\n| 1 | 2 |')
    expect(html).toContain('katex')
    expect(html).toContain('<strong>加粗</strong>')
    expect(html).toContain('<table>')
  })
})
