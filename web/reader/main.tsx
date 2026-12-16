import { createRoot } from "react-dom/client";
import { Reader } from "./Reader.js";

const root = document.getElementById("reader");
if (!root?.dataset.bookId || root.dataset.bookTitle === undefined) {
  throw new Error("Missing reader book metadata");
}
createRoot(root).render(<Reader key={root.dataset.bookId} bookId={root.dataset.bookId} title={root.dataset.bookTitle} />);
