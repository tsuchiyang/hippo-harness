import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {markdown, renderMarkdownFragment} from './ui/file-view.js'

function createFakeDom() {
  class FakeNode {
    constructor(nodeType, tagName = '', text = '') {
      this.nodeType = nodeType
      this.tagName = tagName.toLowerCase()
      this.children = []
      this.childNodes = []
      this.className = ''
      this.dataset = {}
      this.title = ''
      this.tabIndex = 0
      this.start = 1
      this._text = text
    }
    get textContent() {
      if (this.nodeType === 3) return this._text
      return this.childNodes.map(c => c.textContent).join('')
    }
    set textContent(value) {
      this._text = String(value)
      this.childNodes = this.nodeType === 3 ? [] : [new FakeNode(3, '', this._text)]
      this.children = []
    }
    append(...items) {
      for (const item of items) {
        if (item == null || item === '') continue
        if (typeof item === 'string') {
          this.childNodes.push(new FakeNode(3, '', item))
        } else if (item.nodeType === 11) {
          for (const child of item.childNodes) {
            this.childNodes.push(child)
            if (child.nodeType === 1) this.children.push(child)
          }
          item.childNodes = []
          item.children = []
        } else {
          this.childNodes.push(item)
          if (item.nodeType === 1) this.children.push(item)
        }
      }
    }
  }
  return {
    createElement: tag => new FakeNode(1, tag),
    createTextNode: text => new FakeNode(3, '', String(text)),
    createDocumentFragment: () => new FakeNode(11, '#fragment'),
  }
}

function collectTags(root, result = []) {
  for (const child of root.children ?? []) {
    result.push(child.tagName)
    collectTags(child, result)
  }
  return result
}

function withFakeDom(t) {
  const previous = globalThis.document
  globalThis.document = createFakeDom()
  t.after(() => { globalThis.document = previous })
}

test('GFM table renders Screenshot-1 escaped pipes, inline code pipes, and safe image syntax', t => {
  withFakeDom(t)
  const source = [
    '| 格式 | 写法 | 效果 |',
    '|---|---|---|',
    '| 表格 | \\| 列 \\| 列 \\| | 对齐排列 |',
    '| 代码 | `a | b` | 等宽字体+高亮 |',
    '| 图片 | ![描述](地址) | 内嵌显示 |',
  ].join('\n')
  const frag = renderMarkdownFragment(source)
  assert.equal(frag.children.length, 1)
  const wrap = frag.children[0]
  assert.equal(wrap.tagName, 'div')
  assert.equal(wrap.className, 'md-table-wrap')
  const table = wrap.children[0]
  assert.equal(table.tagName, 'table')
  const [thead, tbody] = table.children
  assert.equal(thead.tagName, 'thead')
  assert.equal(tbody.tagName, 'tbody')
  assert.deepEqual(thead.children[0].children.map(th => th.textContent), ['格式', '写法', '效果'])
  assert.equal(tbody.children.length, 3)
  assert.deepEqual(tbody.children[0].children.map(td => td.textContent), ['表格', '| 列 | 列 |', '对齐排列'])
  const codeCell = tbody.children[1].children[1]
  assert.equal(codeCell.children.length, 1)
  assert.equal(codeCell.children[0].tagName, 'code')
  assert.equal(codeCell.children[0].textContent, 'a | b')
  assert.deepEqual(tbody.children[2].children.map(td => td.textContent), ['图片', '![描述](地址)', '内嵌显示'])
  assert(!collectTags(frag).includes('img'))
})

test('GFM table handles alignments, padding, truncation, empty cells, escaped backslashes, and inline formatting', t => {
  withFakeDom(t)
  let clicked = 0
  const files = new Map([['plan.md', () => { clicked++ }]])
  const createFileAction = (label, onClick) => {
    const b = document.createElement('button')
    b.textContent = label
    b.onclick = onClick
    return b
  }
  const source = [
    '| 左 | 中 | 右 | 默 |',
    '| :--- | :---: | ---: | --- |',
    '| **粗** | ~~删~~ | [方案](./plan.md) | foo\\\\|extra |',
    '| 缺列 ||',
  ].join('\n')
  const frag = renderMarkdownFragment(source, { files, createFileAction })
  const table = frag.children[0].children[0]
  const [thead, tbody] = table.children
  assert.deepEqual(thead.children[0].children.map(th => th.dataset.align), ['left', 'center', 'right', undefined])
  const row0 = tbody.children[0].children
  assert.equal(row0.length, 4)
  assert.equal(row0[0].children[0].tagName, 'strong')
  assert.equal(row0[0].children[0].textContent, '粗')
  assert.equal(row0[1].children[0].tagName, 'del')
  assert.equal(row0[1].children[0].textContent, '删')
  assert.equal(row0[2].children[0].tagName, 'button')
  assert.equal(row0[2].children[0].dataset.file, 'plan.md')
  row0[2].children[0].onclick()
  assert.equal(clicked, 1)
  assert.equal(row0[3].textContent, 'foo\\')
  const row1 = tbody.children[1].children
  assert.equal(row1.length, 4)
  assert.deepEqual(row1.map(td => td.textContent), ['缺列', '', '', ''])
})

test('table starts cleanly without a blank line after a paragraph and stops at following text', t => {
  withFakeDom(t)
  const source = [
    '下面是对比：',
    'A | B',
    '---|---',
    '1 | 2',
    '紧接说明',
  ].join('\n')
  const frag = renderMarkdownFragment(source)
  assert.deepEqual(frag.children.map(n => n.tagName), ['p', 'div', 'p'])
  assert.equal(frag.children[0].textContent, '下面是对比：')
  assert.equal(frag.children[1].className, 'md-table-wrap')
  assert.equal(frag.children[2].textContent, '紧接说明')
})

test('preview markdown() renders full blocks and blocks XSS / remote images', t => {
  withFakeDom(t)
  const source = [
    '# 会议纪要',
    '',
    '- **要点**：<script>alert(1)</script> ![px](https://example.com/a.png)',
    '',
    '| 列1 | 列2 |',
    '|---|---|',
    '| <img src=x onerror=alert(1)> | `ok` |',
  ].join('\n')
  const article = markdown(source)
  assert.equal(article.tagName, 'article')
  assert.equal(article.className, 'preview-markdown')
  const tags = collectTags(article)
  assert(tags.includes('h1'))
  assert(tags.includes('ul'))
  assert(tags.includes('strong'))
  assert(tags.includes('table'))
  assert(tags.includes('code'))
  assert(!tags.includes('script'))
  assert(!tags.includes('img'))
  assert(article.textContent.includes('<script>alert(1)</script>'))
  assert(article.textContent.includes('<img src=x onerror=alert(1)>'))
})

test('compose.js delegates renderAnswer to shared file-view renderer without innerHTML', () => {
  const src = readFileSync(new URL('./ui/compose.js', import.meta.url), 'utf8')
  assert.match(src, /import\s*\{\s*renderMarkdownFragment\s*\}\s*from\s*'\.\/file-view\.js'/)
  assert.doesNotMatch(src, /\.innerHTML\s*=/)
})
