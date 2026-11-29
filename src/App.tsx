import { BookStudioWorkspace } from "./features/workbench/BookStudioWorkspace";
import { ConfirmDialogHost } from "./components/ConfirmDialog";

export function App() {
  return (
    <>
      <BookStudioWorkspace />
      <ConfirmDialogHost />
    </>
  );
}
