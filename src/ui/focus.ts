import type { BoardController } from "./controller";

export function closeActivityEvidence(controller: BoardController, start: string | undefined) {
  void controller.selectBucket(null).then(() => {
    if (start) document.querySelector<HTMLButtonElement>(`[data-bucket-start="${start}"]`)?.focus();
  });
}

export function closePersonEvidence(controller: BoardController, id: string | undefined) {
  void controller.selectPerson(null).then(() => {
    if (id)
      [...document.querySelectorAll<HTMLButtonElement>("[data-person-id]")]
        .find(button => button.dataset.personId === id)
        ?.focus();
  });
}
