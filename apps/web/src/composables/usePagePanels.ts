import { ref } from 'vue';

// Shared reactive state for page panels/modals.
// Used by both AppHeader (top nav buttons) and PageView (page-level buttons)
// to control the same panels without prop drilling.

const showCommentsPanel = ref(false);
const showVersionHistory = ref(false);
const showShareModal = ref(false);
const commentCount = ref(0);

/** A page of a PDF block that the comments panel shows instead of the whole page. */
export interface PdfCommentTarget {
  fileId: string;
  fileName: string;
  pdfPage: number;
}

const commentTarget = ref<PdfCommentTarget | null>(null);
/** Goes up after each comment change, so PDF blocks reload their page counts. */
const commentsVersion = ref(0);

export function usePagePanels() {
  function openComments() {
    commentTarget.value = null;
    showCommentsPanel.value = true;
  }

  /** Open the comments of one PDF page. */
  function openPdfComments(target: PdfCommentTarget) {
    if (!Number.isInteger(target.pdfPage) || target.pdfPage < 1) {
      throw new RangeError(`PDF page numbers start at 1, got ${target.pdfPage}`);
    }
    commentTarget.value = { ...target };
    showCommentsPanel.value = true;
  }

  function notifyCommentsChanged() {
    commentsVersion.value++;
  }

  function closeComments() {
    showCommentsPanel.value = false;
    commentTarget.value = null;
  }

  function openVersionHistory() {
    showVersionHistory.value = true;
  }

  function closeVersionHistory() {
    showVersionHistory.value = false;
  }

  function openShare() {
    showShareModal.value = true;
  }

  function closeShare() {
    showShareModal.value = false;
  }

  function setCommentCount(count: number) {
    commentCount.value = count;
  }

  /** Close all open panels/modals — call when navigating to a different page. */
  function closePanels() {
    showCommentsPanel.value = false;
    commentTarget.value = null;
    showVersionHistory.value = false;
    showShareModal.value = false;
  }

  return {
    showCommentsPanel,
    showVersionHistory,
    showShareModal,
    commentCount,
    commentTarget,
    commentsVersion,
    openComments,
    openPdfComments,
    notifyCommentsChanged,
    closeComments,
    openVersionHistory,
    closeVersionHistory,
    openShare,
    closeShare,
    setCommentCount,
    closePanels,
  };
}
