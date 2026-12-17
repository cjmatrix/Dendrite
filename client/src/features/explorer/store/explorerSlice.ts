import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type { FileNode } from "../types/types";

interface ExplorerState {
  tree: FileNode;
  activeSidebarRootId: string | null;
  systemChatsFolderId: string | null;
  isExplorerModalOpen: boolean;
  isRecallOverlayOpen: boolean;
  isShareMode: boolean;
  isExpandedTracker: Record<string,boolean>;
}

const EXPANDED_FOLDERS_STORAGE_KEY = "dendrites_expanded_folder";
const MAX_PERSISTED_EXPANDED_FOLDERS = 5;

function capExpandedTracker(
  tracker: Record<string, boolean>,
): Record<string, boolean> {
  const openEntries = Object.entries(tracker)
    .filter(([, isOpen]) => isOpen === true)
    .slice(-MAX_PERSISTED_EXPANDED_FOLDERS);
  return Object.fromEntries(openEntries);
}

function loadExpandedTracker(): Record<string, boolean> {
  try {
    const raw = JSON.parse(
      localStorage.getItem(EXPANDED_FOLDERS_STORAGE_KEY) || "{}",
    ) as Record<string, boolean>;
    if (!raw || typeof raw !== "object") return {};
    const capped = capExpandedTracker(raw);
    if (Object.keys(capped).length !== Object.keys(raw).length) {
      localStorage.setItem(EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify(capped));
    }
    return capped;
  } catch {
    return {};
  }
}

function persistExpandedTracker(tracker: Record<string, boolean>): void {
  const capped = capExpandedTracker(tracker);
  localStorage.setItem(EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify(capped));
}

const initialState: ExplorerState = {
  tree: {
    id: "root",
    name: "PROJECT",
    type: "folder",
    isExpanded: true,
    children: [],
  },
  activeSidebarRootId: localStorage.getItem("dendrites_active_folder") || null,
  systemChatsFolderId: null,
  isExplorerModalOpen: false,
  isRecallOverlayOpen: false,
  isShareMode: false,
  isExpandedTracker: loadExpandedTracker(),
};

const explorerSlice = createSlice({
  name: "explorer",
  initialState,
  reducers: {
    setTree: (state, action: PayloadAction<FileNode>) => {
      state.tree = action.payload;
    },
    setSystemChatsFolderId: (state, action: PayloadAction<string | null>) => {
      state.systemChatsFolderId = action.payload;
    },
    setActiveSidebarRootId: (state, action: PayloadAction<string | null>) => {
      state.activeSidebarRootId = action.payload;
      if (action.payload) {
        localStorage.setItem("dendrites_active_folder", action.payload);
      } else {
        localStorage.removeItem("dendrites_active_folder");
      }
    },
    toggleExplorerModal: (
      state,
      action: PayloadAction<boolean | undefined>,
    ) => {
      if (action.payload !== undefined) {
        state.isExplorerModalOpen = action.payload;
      } else {
        state.isExplorerModalOpen = !state.isExplorerModalOpen;
      }
    },
    toggleRecallOverlay: (
      state,
      action: PayloadAction<boolean | undefined>,
    ) => {
      if (action.payload !== undefined) {
        state.isRecallOverlayOpen = action.payload;
      } else {
        state.isRecallOverlayOpen = !state.isRecallOverlayOpen;
      }
    },
    setIsShareMode: (state, action: PayloadAction<boolean>) => {
      state.isShareMode = action.payload;
    },
    setIsExpandedTracker: (state, action: PayloadAction<string>) => {
      const folderId = action.payload;
      if (state.isExpandedTracker[folderId]) {
        delete state.isExpandedTracker[folderId];
      } else {
       
        delete state.isExpandedTracker[folderId];
        state.isExpandedTracker[folderId] = true;
      }

      persistExpandedTracker(state.isExpandedTracker);
    },
    expandFolderTemporarily: (state, action: PayloadAction<string>) => {
      state.isExpandedTracker[action.payload] = true;
    },
    collapseAllFolders: (state) => {
      state.isExpandedTracker = {};
      localStorage.setItem(EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify({}));
    },
  },
});

export const {
  setTree,
  setSystemChatsFolderId,
  setActiveSidebarRootId,
  toggleExplorerModal,
  toggleRecallOverlay,
  setIsShareMode,
  setIsExpandedTracker,
  expandFolderTemporarily,
  collapseAllFolders,
} = explorerSlice.actions;
export default explorerSlice.reducer;
