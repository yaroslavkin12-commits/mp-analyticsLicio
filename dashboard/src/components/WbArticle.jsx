import React from 'react';
import { wbArticleUrl } from '../lib/artLinks';

export default function WbArticle({ article, sku }) {
  const href = wbArticleUrl(sku);
  return <span data-no-art>
    {href ? <a className="art-link wb-article" href={href} target="_blank" rel="noopener noreferrer"
      title="Открыть карточку на Wildberries" onClick={e => e.stopPropagation()}>{article}</a> : article}
    <span className="art-cp" role="button" tabIndex={0} data-copy={article}
      aria-label={`Скопировать артикул ${article}`} title="Скопировать артикул">⧉</span>
  </span>;
}
