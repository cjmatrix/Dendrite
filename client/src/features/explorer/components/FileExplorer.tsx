import { useRef, useState, useEffect } from "react";
import { Plus, FolderPlus, FolderMinus, MessageSquare, Check, Folder, ChevronLeft, Brain, Menu, LogOut, Settings, Download, Crown, Search, Home } from "lucide-react";
import { useNavigate, useParams } from "react-router-dom";
import { SettingsModal } from "../../chat/components/SettingsModal";
import toast from "react-hot-toast";
import { useResizable } from "../../../hooks/useResizable";
import { ImportSharedModal } from "./ImportSharedModal";
import { SearchExplorerModal } from "./SearchExplorerModal";

import type { FileNode } from "../types/types";
import { FileItem } from "./FileItem";
import { useAppDispatch, useAppSelector } from "../../../store/store";
import { setActiveSidebarRootId, toggleExplorerModal, toggleRecallOverlay, collapseAllFolders } from "../store/explorerSlice";
import DendritesLogo from "../../../components/DendritesLogo";
import { logout } from "../../auth/store/authSlice";

import { useFileExplorer, useExplorerMutations } from "../hooks/useFileExplorer";
import { useIsMutating } from "@tanstack/react-query";

export default function FileExplorer() {
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const { activeSidebarRootId, isShareMode } = useAppSelector((state) => state.explorer);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const { token } = useParams<{ token?: string }>();
  const user = useAppSelector((state) => state.auth.user);
  const [isDownloadModalOpen, setIsDownloadModalOpen] = useState(false);
  const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);
  const [searchInitialFolderId, setSearchInitialFolderId] = useState<string | undefined>(undefined);
  const isAgentPending = useIsMutating({ mutationKey: ["sendAgentMessage"] }) > 0;

  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 768,
  );

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useEffect(()=>{
    setSearchInitialFolderId(activeSidebarRootId?activeSidebarRootId:undefined)
  },[activeSidebarRootId])


  const {
    items: rootItems,
    activeRootName,
    isSystemChatsRoot,
    isLoading: isExplorerLoading,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    recallCount,
  } = useFileExplorer();
  const { createFolder, createChat } = useExplorerMutations();

 
  const [shouldAnimate, setShouldAnimate] = useState(false);
  useEffect(() => {
    const triggerAnimation = () => {
      setShouldAnimate(true);
      setTimeout(() => setShouldAnimate(false), 1250);
    };
    window.addEventListener("recall:notification-pushed", triggerAnimation);
    return () => window.removeEventListener("recall:notification-pushed", triggerAnimation);
  }, []);

  useEffect(() => {
    const handleSearchInFolder = (e: CustomEvent) => {
      setSearchInitialFolderId(e.detail.folderId);
      setIsSearchModalOpen(true);
    };
    window.addEventListener("open-search-modal", handleSearchInFolder as EventListener);
    return () => window.removeEventListener("open-search-modal", handleSearchInFolder as EventListener);
  }, []);


  const [isCollapsed, setIsCollapsed] = useState(false);
  const sidebarRef = useRef<HTMLDivElement>(null);

  const {
    width,
    isResizing,
    startResizing: triggerStartResizing,
  } = useResizable({
    initialWidth: 380,
    minWidth: 150,
    maxWidth: 1280,
    direction: "right",
    containerRef: sidebarRef,
  });

  const startResizing = (e: React.MouseEvent) => {
    if (isCollapsed) return;
    triggerStartResizing(e);
  };





  useEffect(() => {
    const handler = () => {
      setIsCollapsed(false);
      setRootCreating("folder");
    };

    window.addEventListener("root-folder-creation", handler);

    return () => window.removeEventListener("root-folder-creation", handler);
  }, []);
  // Root creation 
  const [rootCreating, setRootCreating] = useState<"chat"|"folder" |"agent"| null>(null);
  const [rootNewName, setRootNewName] = useState("");

  const startRootCreate = (type: "chat"|"folder" |"agent") => {
    setRootCreating(type);
    setRootNewName("");
  };

  const handleRootCreate = (type?:string) => {
    const targetParentId = activeSidebarRootId ?? null;
    if (rootNewName.trim()) {
      if (rootCreating === "folder") {
        createFolder({ name: rootNewName, parentId: targetParentId });
      } else if(rootCreating==="chat"){
        createChat({ title: rootNewName, folderId: targetParentId});
      }
      else if(rootCreating==="agent"){
         createChat({ title: rootNewName, folderId: targetParentId ,type});
      }
    }
    setRootCreating(null);
    setRootNewName("");
  };

  const [blankContextMenu, setBlankContextMenu] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!blankContextMenu) return;
    const close = () => setBlankContextMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [blankContextMenu]);

  const handleLogout = async () => {
    try {
      await dispatch(logout()).unwrap();
      navigate("/login");
    } catch (err) {
      console.error("Failed to logout:", err);
    }
  };

  const handleBlankContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (isShareMode) return;
    const menuWidth = 192; 
    const menuHeight = 130; 
    const x = e.clientX + menuWidth > window.innerWidth ? Math.max(10, window.innerWidth - menuWidth - 10) : e.clientX;
    const y = e.clientY + menuHeight > window.innerHeight ? Math.max(10, window.innerHeight - menuHeight - 10) : e.clientY;
    setBlankContextMenu({ x, y });
  };

  return (
    <div className=" flex ">
      <div
        className="relative h-[100dvh] z-40 flex flex-col items-center bg-neutral-950/40 border-r border-zinc-900 pt-3 gap-3"
        style={{ width: 50 }}
      >
        <button
          onClick={() => setIsCollapsed((s) => !s)}
          className="w-8 h-8 rounded-lg text-zinc-400 hover:text-zinc-200 flex items-center justify-center hover:bg-zinc-800/40 transition-colors cursor-pointer"
          title={isCollapsed ? "Open Explorer" : "Collapse Explorer"}
        >
          {isCollapsed ? <Menu size={16} /> : <ChevronLeft size={16} />}
        </button>

        {!isShareMode && (
          <button
            onClick={() => {
             
              navigate("/");
            }}
            className="w-8 h-8 rounded-lg text-zinc-400 hover:text-cyan-400 flex items-center justify-center hover:bg-zinc-800/40 transition-colors cursor-pointer"
            title="Home (New Chat)"
          >
            <Home size={16} />
          </button>
        )}

        {!isShareMode && (
          <button
            onClick={() => navigate("/billing")}
            className="w-8 h-8 rounded-lg text-zinc-400 hover:text-zinc-205 flex items-center justify-center hover:bg-zinc-800/40 transition-colors"
            title={user?.tier && user.tier !== "free" ? "Manage Subscription" : "Upgrade Plan"}
          >
            <Crown size={16} className=" text-amber-300" />
          </button>
        )}

        {!isShareMode && (
          <button
            onClick={() => dispatch(toggleExplorerModal())}
            className="w-8 h-8 rounded-lg text-zinc-400 hover:text-zinc-200 flex items-center justify-center hover:bg-zinc-800/40 transition-colors"
            title="Full Explorer Center"
          >
            <Folder size={16} />
          </button>
        )}

        {!isShareMode && (
          <button
            onClick={() => setIsSettingsOpen(true)}
            className="w-8 h-8 rounded-lg text-zinc-400 hover:text-zinc-200 flex items-center justify-center hover:bg-zinc-800/40 transition-colors"
            title="Settings"
          >
            <Settings size={16} />
          </button>
        )}

        {!isShareMode && (
          <button
            onClick={handleLogout}
            className="w-8 h-8 rounded-lg text-red-400/80 hover:text-red-400 flex items-center justify-center hover:bg-red-500/10 transition-colors"
            title="Sign Out"
          >
            <LogOut size={16} />
          </button>
        )}
      </div>

      <SettingsModal 
        isOpen={isSettingsOpen} 
        onClose={() => setIsSettingsOpen(false)} 
      />

      <div
        ref={sidebarRef}
        style={{ width: isCollapsed ? 0 : (isMobile ? "calc(100vw - 50px)" : `${width}px`) }}
        className={`relative h-[100dvh] bg-neutral-950/40 shrink-0 flex flex-col pt-0 z-20 backdrop-blur-3xl max-w-[calc(100vw-50px)] md:max-w-none ${
          isResizing ? "" : "transition-all duration-500"
        } ${
          isAgentPending 
            ? "border border-amber-500 shadow-[0_0_20px_rgba(245,158,11,0.25)] animate-pulse" 
            : "border-r border-zinc-800/90"
        }`}
      >
        {!isCollapsed && (
          <>
            {/* Logo */}
            <div
              onClick={() => {
                dispatch(setActiveSidebarRootId(null));
                navigate("/");
              }}
              className="h-13 flex items-center gap-2.5 px-5 py-4 border-b border-zinc-800/40 bg-zinc-900/20 backdrop-blur-md cursor-pointer hover:bg-zinc-800/30 transition-colors group"
              title="Go to Home"
            >
              <DendritesLogo size={28} className="group-hover:scale-105 transition-transform" />
              <span className="text-[18px] font-black tracking-tight bg-clip-text text-transparent bg-linear-to-r from-neutral-200 to-sky-200/40 drop-shadow-sm select-none">
                Nurons
              </span>
            </div>

            {/* Header */}
            <div className="flex items-center justify-between px-4 pt-4 pb-2">
              <h2 className="flex flex-col gap-0.5">
                {activeSidebarRootId && (
                  <button
                    onClick={() => dispatch(setActiveSidebarRootId(null))}
                    className="flex items-center gap-1 text-[9.5px] font-bold uppercase tracking-wider text-zinc-500 hover:text-cyan-400 transition-colors w-fit cursor-pointer"
                    title="Back to Root"
                  >
                    <ChevronLeft size={12} strokeWidth={3} /> BACK
                  </button>
                )}
                <span className="truncate max-w-[160px] text-[10px] font-extrabold uppercase tracking-[0.15em] text-zinc-400/80">
                  {activeSidebarRootId ? activeRootName : (isShareMode ? "SHARED PREVIEW" : "WORKSPACE")}
                </span>
              </h2>
              {!isShareMode && (
                <div className="flex items-center gap-1 bg-zinc-900/60 p-1 rounded-lg border border-zinc-800/50 shadow-inner">
                  <button
                    onClick={() => {
                     
                      navigate("/");
                    }}
                    className="p-1.5 text-zinc-400 hover:text-cyan-400 hover:bg-zinc-800 rounded-md transition-all active:scale-95 cursor-pointer"
                    title="Home (New Chat)"
                  >
                    <Home size={14} strokeWidth={2.5} />
                  </button>
                  <div className="w-px h-3.5 bg-zinc-700/50 mx-0.5"></div>
                  <button
                    onClick={() => setIsSearchModalOpen(true)}
                    className="p-1.5 text-zinc-400 hover:text-cyan-400 hover:bg-zinc-800 rounded-md transition-all active:scale-95 cursor-pointer"
                    title="Search"
                  >
                    <Search size={14} strokeWidth={2.5} />
                  </button>
                  <div className="w-px h-3.5 bg-zinc-700/50 mx-0.5"></div>
                  <button
                    onClick={() => startRootCreate("chat")}
                    className="p-1.5 text-zinc-400 hover:text-cyan-400 hover:bg-zinc-800 rounded-md transition-all active:scale-95"
                    title="New Chat"
                  >
                    <Plus size={14} strokeWidth={2.5} />
                  </button>
                  <div className="w-px h-3.5 bg-zinc-700/50 mx-0.5"></div>
                  <button
                    onClick={() => startRootCreate("folder")}
                    className="p-1.5 text-zinc-400 hover:text-cyan-400 hover:bg-zinc-800 rounded-md transition-all active:scale-95"
                    title="New Folder"
                  >
                    <FolderPlus size={14} strokeWidth={2.5} />
                  </button>
                  <div className="w-px h-3.5 bg-zinc-700/50 mx-0.5"></div>
                  <button
                    onClick={() => dispatch(collapseAllFolders())}
                    className="p-1.5 text-zinc-400 hover:text-cyan-400 hover:bg-zinc-800 rounded-md transition-all active:scale-95"
                    title="Collapse All Folders"
                  >
                    <FolderMinus size={14} strokeWidth={2.5} />
                  </button>
                </div>
              )}
            </div>

            {/* File Tree */}
            <div
              className="flex-1 overflow-y-auto px-4 py-2 scrollbar-thin scrollbar-thumb-zinc-800 hover:scrollbar-thumb-zinc-700 scrollbar-track-transparent space-y-[2px]"
              onContextMenu={handleBlankContextMenu}
            >
              {isExplorerLoading ? (
                <div className="px-2 py-3 space-y-2">
                  <div className="h-6 rounded-lg bg-zinc-900/60 animate-pulse" />
                  <div className="h-6 rounded-lg bg-zinc-900/50 animate-pulse" />
                  <div className="h-6 rounded-lg bg-zinc-900/40 animate-pulse" />
                </div>
              ) : (
                <>
                  {rootItems.map((child: FileNode) => (
                    <FileItem key={child.id} node={child} />
                  ))}

                  {hasNextPage && (
                    <button
                      onClick={() => fetchNextPage()}
                      disabled={isFetchingNextPage}
                      className={`w-full text-left px-2 py-1.5 text-[11px] font-semibold hover:bg-zinc-900/60 rounded-lg transition-colors cursor-pointer disabled:opacity-50 ${
                        isSystemChatsRoot
                          ? "text-cyan-400/80 hover:text-cyan-300"
                          : "text-zinc-400 hover:text-cyan-300"
                      }`}
                    >
                      {isFetchingNextPage
                        ? isSystemChatsRoot
                          ? "Loading older chats..."
                          : "Loading more..."
                        : isSystemChatsRoot
                          ? "Load more chats"
                          : "Show more..."}
                    </button>
                  )}
                </>
              )}

              {/* Root-level inline input */}
              {rootCreating && (
                <div className="mx-3 mb-3 px-3 py-2 bg-zinc-900/50 border border-zinc-800/50 rounded-xl animate-in slide-in-from-top-4 duration-300">
                  <div className="flex items-center justify-between mb-1.5">
                    
                   
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      autoFocus
                      className="flex-1 bg-black/40 border border-zinc-700/50 focus:border-cyan-500/50 rounded-lg text-[12.5px] font-medium text-white outline-none px-2.5 py-1.5 transition-all shadow-inner placeholder:text-zinc-600"
                      placeholder={`Enter ${rootCreating} name...`}
                      onChange={(e) => setRootNewName(e.target.value)}
                      onBlur={() => { setRootCreating(null); setRootNewName(""); }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") handleRootCreate("agent");
                        if (e.key === "Escape") { setRootCreating(null); setRootNewName(""); }
                      }}
                    />
                    <button
                      onMouseDown={(e) => { e.preventDefault(); handleRootCreate("agent"); }}
                      className="p-1 text-emerald-400 hover:text-white hover:bg-emerald-600/80 rounded transition-colors"
                    >
                      <Check size={16} />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Blank area context menu */}
            {blankContextMenu && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setBlankContextMenu(null)} />
                <div
                  style={{ top: blankContextMenu.y, left: blankContextMenu.x }}
                  className="fixed z-50 bg-[var(--theme-bg-surface)] border border-zinc-800 shadow-2xl rounded-xl py-1.5 w-48 text-sm text-gray-200 overflow-hidden"
                >
                  <button
                    className="w-full text-left px-3 py-1.5 hover:bg-cyan-600 hover:text-white flex items-center gap-2 transition-colors"
                    onClick={(e) => { e.stopPropagation(); startRootCreate("chat"); setBlankContextMenu(null); }}
                  >
                    <MessageSquare size={14} /> New Chat
                  </button>
                  <button
                    className="w-full text-left px-3 py-1.5 hover:bg-cyan-600 hover:text-white flex items-center gap-2 transition-colors"
                    onClick={(e) => { e.stopPropagation(); startRootCreate("folder"); setBlankContextMenu(null); }}
                  >
                    <FolderPlus size={14} /> New Folder
                  </button>
                  <button
                    className="w-full text-left px-3 py-1.5 hover:bg-cyan-600 hover:text-white flex items-center gap-2 transition-colors"
                    onClick={(e) => { e.stopPropagation(); startRootCreate("agent"); setBlankContextMenu(null); }}
                  >
                    <Brain size={14} /> New Agent
                  </button>
                </div>
              </>
            )}

            {/* Bottom Action Bar */}
            <div className="px-4 py-4 bg-zinc-900/40 border-t border-zinc-800/50 backdrop-blur-md relative z-10 before:absolute before:inset-0 before:bg-linear-to-t before:from-[#09090b] before:to-transparent before:-z-10">
              {isShareMode ? (
                <button
                  onClick={() => {
                    if (!user) {
                      toast.error("Please sign in to import this shared content.");
                       navigate("/")
                      return;
                    }
                    setIsDownloadModalOpen(true);
                  }}
                  className="group w-full flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-linear-to-r from-indigo-600 to-indigo-700 hover:from-indigo-500 hover:to-indigo-600 text-white transition-all border border-indigo-500/20 hover:border-indigo-400/50 text-[12px] font-bold shadow-[0_4px_20px_-10px_rgba(99,102,241,0.5)] active:scale-[0.98]"
                >
                  <Download size={14} strokeWidth={2.5} className="text-white group-hover:drop-shadow-[0_0_8px_rgba(255,255,255,0.8)] transition-all" />
                  Import Workspace
                </button>
              ) : (
                <>
                  <button
                    onClick={() => navigate("/billing")}
                    className="group w-full flex items-center justify-center gap-2 py-2 px-3 mb-2 rounded-xl bg-zinc-800 hover:bg-zinc-800/80 text-zinc-300 hover:text-zinc-100 transition-all border border-zinc-800/60 hover:border-zinc-700 text-[12px] font-bold active:scale-[0.98]"
                  >
                    <Crown size={14} className="text-amber-300 group-hover:text-zinc-205 transition-colors" />
                    {user?.tier && user.tier !== "free" ? "Manage Subscription" : "Upgrade Plan"}
                  </button>
                  <button
                    onClick={() => dispatch(toggleRecallOverlay(true))}
                    className="relative group w-full flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-linear-to-r from-purple-600 to-indigo-600/50 hover:from-purple-500 hover:to-indigo-500/50 text-white/90 hover:text-purple-100 transition-all border border-purple-500/20 hover:border-purple-400/50 text-[12px] font-bold shadow-[0_4px_20px_-10px_rgba(168,85,247,0.3)] hover:shadow-[0_4px_20px_-8px_rgba(168,85,247,0.5)] active:scale-[0.98]"
                  >
                    <Brain size={14} strokeWidth={2.5} className="text-white/80 group-hover:drop-shadow-[0_0_8px_rgba(168,85,247,0.8)] transition-all" />
                    <p>Active Recall</p>
                    <div className="absolute right-4 top-2 flex items-center justify-between px-1 mb-2">
                      <div className={`flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-purple-500/10 border border-purple-500/20 ${shouldAnimate ? "animate-bounce-pop border-purple-400 shadow-[0_0_15px_rgba(168,85,247,0.4)]" : ""}`}>
                        <span className="text-[11px] font-black text-white tabular-nums">{recallCount}</span>
                        <div className={`w-1 h-1 rounded-full bg-white ${shouldAnimate ? "animate-pulse scale-150" : ""}`} />
                      </div>
                    </div>
                  </button>
                </>
              )}
            </div>
          </>
        )}

        <div
          className="absolute top-0 right-0 w-[4px] h-full cursor-col-resize hover:bg-cyan-500/50 z-30 transition-colors duration-300 delay-100"
          onMouseDown={startResizing}
        />
      </div>

      {isShareMode && token && (
        <ImportSharedModal
          isOpen={isDownloadModalOpen}
          onClose={() => setIsDownloadModalOpen(false)}
          token={token}
        />
      )}

      {isSearchModalOpen && (
        <SearchExplorerModal
          onClose={() => {
            setIsSearchModalOpen(false);
            setSearchInitialFolderId(activeSidebarRootId?activeSidebarRootId:undefined);
          }}
          initialFolderId={searchInitialFolderId}
          initialFolderName={
            searchInitialFolderId && searchInitialFolderId === activeSidebarRootId
              ? activeRootName
              : undefined
          }
          onNavigate={(type, id) => {
            if (type === "folder") {
              dispatch(setActiveSidebarRootId(id));
            } else {
              navigate(`/${id}`);
            }
          }}
        />
      )}
    </div>
  );
}
