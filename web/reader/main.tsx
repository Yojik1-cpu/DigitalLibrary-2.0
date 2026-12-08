import { createRoot } from "react-dom/client";

function ReaderShell({ bookId, title }: { bookId: string; title: string }) {
  return (
    <main>
      <nav aria-label="Навигация по книге">
        <a href={`/books/${bookId}`}>← К карточке книги</a>
      </nav>
      <h1>{title}</h1>
    </main>
  );
}

const root = document.getElementById("reader");
if (!root?.dataset.bookId || root.dataset.bookTitle === undefined) {
  throw new Error("Missing reader book metadata");
}
createRoot(root).render(<ReaderShell bookId={root.dataset.bookId} title={root.dataset.bookTitle} />);
