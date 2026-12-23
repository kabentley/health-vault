import React, { useMemo, useState } from "react";
import { Check, Copy, Info } from "lucide-react";
import {
  isSummaryTableRow,
  parseInlineTokens,
  parseMarkdownBlocks,
  tableToTsv,
  type InlineToken,
  type MarkdownBlock,
  type TableAlignment,
} from "../utils/markdownReport";

interface MarkdownReportProps {
  content: string;
  onOpenDocument: (docId: number, page?: number) => void;
}

const InlineNodes: React.FC<{
  tokens: InlineToken[];
  onOpenDocument: (docId: number, page?: number) => void;
}> = ({ tokens, onOpenDocument }) => (
  <>
    {tokens.map((tok, idx) => {
      switch (tok.type) {
        case "doc_citation":
          return (
            <button
              key={idx}
              type="button"
              className="md-doc-pill"
              onClick={() => onOpenDocument(tok.docId, tok.page)}
              title={
                tok.page
                  ? `Open Document #${tok.docId} at page ${tok.page}`
                  : `Open Document #${tok.docId}`
              }
            >
              {tok.page ? `Doc #${tok.docId} · p. ${tok.page}` : `Doc #${tok.docId}`}
            </button>
          );
        case "phi_token":
          return (
            <span key={idx} className="md-phi-pill">
              {tok.label}
            </span>
          );
        case "bold":
          return (
            <strong key={idx}>
              <InlineNodes tokens={tok.children} onOpenDocument={onOpenDocument} />
            </strong>
          );
        case "italic":
          return (
            <em key={idx}>
              <InlineNodes tokens={tok.children} onOpenDocument={onOpenDocument} />
            </em>
          );
        case "code":
          return (
            <code key={idx} className="md-inline-code">
              {tok.text}
            </code>
          );
        case "text":
        default:
          return <React.Fragment key={idx}>{tok.text}</React.Fragment>;
      }
    })}
  </>
);

const ReportTable: React.FC<{
  headers: string[];
  alignments: TableAlignment[];
  rows: string[][];
  onOpenDocument: (docId: number, page?: number) => void;
}> = ({ headers, alignments, rows, onOpenDocument }) => {
  const [copied, setCopied] = useState(false);

  const handleCopyTsv = async () => {
    try {
      await navigator.clipboard.writeText(tableToTsv(headers, rows));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="md-table-card">
      <div className="md-table-bar">
        <span className="mono">
          {rows.length} {rows.length === 1 ? "row" : "rows"}
        </span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void handleCopyTsv()}
          title="Copy tab-separated values for Excel"
        >
          {copied ? <Check size={12} color="#059669" /> : <Copy size={12} />}
          {copied ? "Copied" : "Copy for Excel"}
        </button>
      </div>
      <div className="table-wrap">
        <table className="md-table">
          <thead>
            <tr>
              {headers.map((header, colIdx) => (
                <th key={colIdx} style={{ textAlign: alignments[colIdx] ?? "left" }}>
                  <InlineNodes tokens={parseInlineTokens(header)} onOpenDocument={onOpenDocument} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIdx) => {
              const isSummary = isSummaryTableRow(row[0] ?? "");
              return (
                <tr key={rowIdx} className={isSummary ? "md-row-summary" : ""}>
                  {headers.map((_, colIdx) => {
                    const align = alignments[colIdx] ?? "left";
                    return (
                      <td
                        key={colIdx}
                        style={{ textAlign: align }}
                        className={align === "right" ? "mono" : ""}
                      >
                        <InlineNodes
                          tokens={parseInlineTokens(row[colIdx] ?? "")}
                          onOpenDocument={onOpenDocument}
                        />
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const MarkdownReport: React.FC<MarkdownReportProps> = ({ content, onOpenDocument }) => {
  const blocks = useMemo<MarkdownBlock[]>(() => parseMarkdownBlocks(content), [content]);

  return (
    <div className="md-report">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const tokens = parseInlineTokens(block.text);
            if (block.level <= 2) {
              return (
                <h3 key={idx} className="md-h2">
                  <InlineNodes tokens={tokens} onOpenDocument={onOpenDocument} />
                </h3>
              );
            }
            if (block.level === 3) {
              return (
                <h4 key={idx} className="md-h3">
                  <InlineNodes tokens={tokens} onOpenDocument={onOpenDocument} />
                </h4>
              );
            }
            return (
              <h5 key={idx} className="md-h4">
                <InlineNodes tokens={tokens} onOpenDocument={onOpenDocument} />
              </h5>
            );
          }

          case "table":
            return (
              <ReportTable
                key={idx}
                headers={block.headers}
                alignments={block.alignments}
                rows={block.rows}
                onOpenDocument={onOpenDocument}
              />
            );

          case "list": {
            const Tag = block.ordered ? "ol" : "ul";
            return (
              <Tag key={idx} className="md-list">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>
                    <InlineNodes tokens={parseInlineTokens(item)} onOpenDocument={onOpenDocument} />
                  </li>
                ))}
              </Tag>
            );
          }

          case "blockquote":
            return (
              <blockquote key={idx} className="md-blockquote">
                {block.lines.map((line, lIdx) => (
                  <p key={lIdx}>
                    <InlineNodes tokens={parseInlineTokens(line)} onOpenDocument={onOpenDocument} />
                  </p>
                ))}
              </blockquote>
            );

          case "code":
            return (
              <pre key={idx} className="md-code-block">
                <code>{block.content}</code>
              </pre>
            );

          case "hr":
            return <hr key={idx} className="md-hr" />;

          case "paragraph": {
            const trimmed = block.text.trim();
            const isCallout = /^(?:note|important|warning)\s*:/i.test(trimmed);
            const isDisclaimer =
              trimmed.length < 280 &&
              /(?:verify.*(?:physician|doctor)|consult.*(?:physician|doctor)|medical advice)/i.test(trimmed);

            if (isCallout) {
              return (
                <div key={idx} className="md-callout">
                  <Info size={14} color="#d97706" style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <InlineNodes tokens={parseInlineTokens(block.text)} onOpenDocument={onOpenDocument} />
                  </div>
                </div>
              );
            }
            if (isDisclaimer) {
              return (
                <p key={idx} className="md-disclaimer">
                  <InlineNodes tokens={parseInlineTokens(block.text)} onOpenDocument={onOpenDocument} />
                </p>
              );
            }
            return (
              <p key={idx} className="md-p">
                <InlineNodes tokens={parseInlineTokens(block.text)} onOpenDocument={onOpenDocument} />
              </p>
            );
          }
        }
      })}
    </div>
  );
};
