"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase/client";
import type { Book, EventWithBook, User } from "@/lib/types";
import { UserHeader } from "@/components/UserHeader";
import { NextEventBanner } from "@/components/NextEventBanner";
import { BooksPageSkeleton } from "@/components/Skeleton";
import { PullToRefreshWrapper } from "@/components/PullToRefreshWrapper";
import { toast } from "sonner";
import { Plus, X, ExternalLink, Bookmark, Trash2, Loader2, Wand2, Tag, User as UserIcon, CalendarDays, RotateCcw, ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "@/lib/utils";

const toJSTDate = (utcStr: string) =>
  new Date(new Date(utcStr).getTime() + 9 * 60 * 60 * 1000).toISOString().split("T")[0];

// 候補本(未削除・イベント未使用)は最新この件数だけ保持し、超過分は自動で削除済みへ移動する
const ACTIVE_KEEP = 50;
// 削除済みの本は最新この件数だけ保持し、超過分は自動で完全削除する
const DELETED_KEEP = 50;

const ADMIN_USER_ID = "5a639e0f-b32c-41da-ab61-56c91ddb99b3";

export default function BooksPage() {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [books, setBooks] = useState<Book[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [usedBookIds, setUsedBookIds] = useState<string[]>([]);

  // ── Optimistic UI 用state ──────────────────────────────────────
  const [myNominationBookId, setMyNominationBookId] = useState<string | null>(null);
  const [nominatedBookIds, setNominatedBookIds] = useState<string[]>([]);
  // ─────────────────────────────────────────────────────────────

  const [nextEvent, setNextEvent] = useState<EventWithBook | null>(null);
  const [lastPastEventDate, setLastPastEventDate] = useState<string | null>(null);
  const [selectedCat, setSelectedCat] = useState<string>("すべて");
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);

  // Add book form
  const [showAddForm, setShowAddForm] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newAuthor, setNewAuthor] = useState("");
  const [newCat, setNewCat] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [submittingBook, setSubmittingBook] = useState(false);
  const [fetchingMeta, setFetchingMeta] = useState(false);

  // ── 削除確認モーダル ───────────────────────────────────────────
  const [bookToDelete, setBookToDelete] = useState<Book | null>(null);

  // ── カテゴリ変更モーダル（adminのみ） ─────────────────────────
  const [bookToEditCat, setBookToEditCat] = useState<Book | null>(null);
  const [editCatValue, setEditCatValue] = useState("");
  const [savingBookCat, setSavingBookCat] = useState(false);

  // ── 削除済みの本（一覧下部・全員が閲覧可能） ──────────────────
  const [deletedBooks, setDeletedBooks] = useState<Book[]>([]);
  const [deletedOpen, setDeletedOpen] = useState(false);
  const [deletedQuery, setDeletedQuery] = useState("");
  const [deletedActionId, setDeletedActionId] = useState<string | null>(null);
  const [confirmHardDelete, setConfirmHardDelete] = useState<Book | null>(null);

  // ── 推薦コメント: 選出前にコメントを入力するインラインフォーム ──
  const [pendingNominateBook, setPendingNominateBook] = useState<Book | null>(null);
  const [nominationComment, setNominationComment] = useState("");

  // ── 気になる: localStorage に保存する個人ブックマーク ──────────
  const [interestedBookIds, setInterestedBookIds] = useState<Set<string>>(new Set());

  const userNameRef = useRef<string>("");

  useEffect(() => {
    const stored = localStorage.getItem("bookclub_user");
    if (!stored) { router.replace("/"); return; }
    const user = JSON.parse(stored) as User;
    setCurrentUser(user);
    userNameRef.current = user.user_name;

    // 気になる: localStorage から読み込み
    const storedInterested = localStorage.getItem(`bookclub_interested_${user.user_name}`);
    if (storedInterested) {
      setInterestedBookIds(new Set(JSON.parse(storedInterested)));
    }

    loadData(user.user_name);
  }, [router]);

  const loadData = useCallback(async (userName?: string) => {
    const uName = userName || userNameRef.current;
    if (!uName) return;

    setLoading((prev) => prev);

    try {
      const [booksRes, catsRes, eventsRes, votesRes] = await Promise.all([
        supabase.from("books").select("*"),
        supabase.from("categories").select("name").order("id"),
        supabase.from("events").select("*, books(*)").order("event_date", { ascending: false }),
        supabase.from("votes").select("*"),
      ]);

      const rawBooks = booksRes.data || [];
      const allBooks = rawBooks.filter((b: any) => !b.deleted_at);
      const allCats = catsRes.data?.map((c: any) => c.name) || [];
      const allEvents = eventsRes.data || [];
      const allVotes = votesRes.data || [];

      // 削除済みの本: 削除日時の新しい順に最新 DELETED_KEEP 件だけ保持し、
      // それを超えた古いものは自動で完全削除する
      const deletedSorted = rawBooks
        .filter((b: any) => !!b.deleted_at)
        .sort((a: any, b: any) => (a.deleted_at < b.deleted_at ? 1 : -1));
      setDeletedBooks(deletedSorted.slice(0, DELETED_KEEP));
      const overflow = deletedSorted.slice(DELETED_KEEP);
      if (overflow.length > 0) {
        supabase
          .from("books")
          .delete()
          .in("id", overflow.map((b: any) => String(b.id)))
          .then(() => {}); // 自動削除はベストエフォート
      }

      const usedIds = allEvents.map((e: any) => String(e.book_id));
      setUsedBookIds(usedIds);

      // 候補本(未削除・イベント未使用)は登録日の新しい順に最新 ACTIVE_KEEP 件だけ保持し、
      // それを超えた古い本は自動で「削除済み」へ移動する
      const candidates = allBooks
        .filter((b: any) => !usedIds.includes(String(b.id)))
        .sort((a: any, b: any) => ((a.created_at || "") < (b.created_at || "") ? 1 : -1));
      const overflowActiveIds = new Set(
        candidates.slice(ACTIVE_KEEP).map((b: any) => String(b.id))
      );
      if (overflowActiveIds.size > 0) {
        supabase
          .from("books")
          .update({ deleted_at: new Date().toISOString() })
          .in("id", [...overflowActiveIds])
          .then(() => {}); // 自動アーカイブはベストエフォート
      }

      const activeVotes = allVotes.filter(
        (v: any) => !usedIds.includes(String(v.book_id))
      );
      const myNom = activeVotes.find(
        (v: any) => v.action === "選出" && v.user_name === uName
      );
      setMyNominationBookId(myNom ? String(myNom.book_id) : null);

      const nomIds = activeVotes
        .filter((v: any) => v.action === "選出")
        .map((v: any) => String(v.book_id));
      setNominatedBookIds(nomIds);

      // 最新の登録済み日程を表示（日付のフィルタなし）
      setNextEvent(allEvents.length > 0 ? (allEvents[0] as EventWithBook) : null);

      const today = toJSTDate(new Date().toISOString());
      const pastEvents = allEvents.filter((e: any) => e.event_date < today);
      if (pastEvents.length > 0) {
        const latestPast = [...pastEvents].sort((a: any, b: any) =>
          b.event_date.localeCompare(a.event_date)
        )[0];
        setLastPastEventDate(latestPast.event_date);
      } else {
        setLastPastEventDate(null);
      }

      setBooks(allBooks.filter((b: any) => !overflowActiveIds.has(String(b.id))));
      setCategories(allCats);
      if (allCats.length > 0 && !newCat) setNewCat(allCats[0]);
    } catch {
      toast.error("データの読み込みに失敗しました");
    } finally {
      setLoading(false);
    }
  }, [newCat]);

  // ── 気になるトグル ─────────────────────────────────────────────
  function toggleInterested(bookId: string) {
    const userName = userNameRef.current;
    setInterestedBookIds((prev) => {
      const next = new Set(prev);
      if (next.has(bookId)) {
        next.delete(bookId);
      } else {
        next.add(bookId);
      }
      localStorage.setItem(`bookclub_interested_${userName}`, JSON.stringify([...next]));
      return next;
    });
  }

  // ── Optimistic UI: 選出（コメント付き） ───────────────────────
  async function handleNominate(book: Book, comment?: string) {
    if (!currentUser) return;
    const bId = String(book.id);

    const prevNomId = myNominationBookId;
    const prevNomIds = [...nominatedBookIds];
    setMyNominationBookId(bId);
    setNominatedBookIds((ids) => [...ids, bId]);
    setActionLoading(bId);
    setPendingNominateBook(null);
    setNominationComment("");

    try {
      const { error } = await supabase.from("votes").insert({
        action: "選出",
        book_id: bId,
        user_name: currentUser.user_name,
        comment: comment?.trim() || null,
      });
      if (error) throw error;
      toast.success(`「${book.title}」を選出したよ 👍`);
      loadData();
    } catch {
      setMyNominationBookId(prevNomId);
      setNominatedBookIds(prevNomIds);
      toast.error("選出に失敗しました。もう一度お試しください");
    } finally {
      setActionLoading(null);
    }
  }

  // ── Optimistic UI: 選出キャンセル ─────────────────────────────
  async function handleCancelNomination() {
    if (!currentUser || !myNominationBookId) return;
    const cancelledId = myNominationBookId;

    setMyNominationBookId(null);
    setNominatedBookIds((ids) => ids.filter((id) => id !== cancelledId));
    setActionLoading("cancel");

    try {
      const { error } = await supabase
        .from("votes")
        .delete()
        .eq("book_id", cancelledId)
        .eq("user_name", currentUser.user_name)
        .eq("action", "選出");
      if (error) throw error;
      toast.success("選出をキャンセルしたよ 🙋");
      loadData();
    } catch {
      setMyNominationBookId(cancelledId);
      setNominatedBookIds((ids) => [...ids, cancelledId]);
      toast.error("キャンセルに失敗しました");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleAddBook(e: React.FormEvent) {
    e.preventDefault();
    if (!newTitle.trim() || !currentUser) {
      toast.warning("タイトルは必ず入力してね 🙏");
      return;
    }
    setSubmittingBook(true);
    try {
      const { error } = await supabase.from("books").insert({
        title: newTitle.trim(),
        author: newAuthor.trim() || undefined,
        category: newCat || undefined,
        url: newUrl.trim() || undefined,
        created_by: currentUser.user_name,
      });
      if (error) throw error;
      toast.success(`「${newTitle}」を登録しました 🚀`);
      setNewTitle(""); setNewAuthor(""); setNewUrl("");
      setShowAddForm(false);
      await loadData();
    } catch {
      toast.error("登録に失敗しました");
    } finally {
      setSubmittingBook(false);
    }
  }

  async function handleAutoFill() {
    if (!newUrl.trim()) return;
    setFetchingMeta(true);
    try {
      const res = await fetch(
        `/api/fetch-book-meta?url=${encodeURIComponent(newUrl.trim())}`
      );
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (data.title) setNewTitle(data.title);
      if (data.author) setNewAuthor(data.author);
      toast.success("書籍情報を自動入力しました");
    } catch {
      toast.error("情報を取得できませんでした。手動で入力してください");
    } finally {
      setFetchingMeta(false);
    }
  }

  // ── 論理削除（kentaのみ） ───────────────────────────────────────
  async function handleDeleteBook(book: Book) {
    setBookToDelete(null);
    try {
      const { error } = await supabase
        .from("books")
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", String(book.id));
      if (error) throw error;
      toast.success(`「${book.title}」を削除しました`);
      loadData();
    } catch {
      toast.error("削除に失敗しました");
    }
  }

  // ── 削除済みの本: 復元 ─────────────────────────────────────────
  // 復元は「復元した人による再登録」とみなし、登録日(created_at)を現在時刻に、
  // 登録者(created_by)を復元操作したユーザーに更新して最新扱いで一覧に戻す
  // （そうしないと古い登録日のまま50冊上限で即再アーカイブされてしまうため）
  async function handleRestore(book: Book) {
    setDeletedActionId(String(book.id));
    try {
      const { error } = await supabase
        .from("books")
        .update({
          deleted_at: null,
          created_at: new Date().toISOString(),
          created_by: currentUser?.user_name || book.created_by || null,
        })
        .eq("id", String(book.id));
      if (error) throw error;
      toast.success(`「${book.title}」を復元しました（最新として一覧に戻りました）`);
      await loadData();
    } catch {
      toast.error("復元に失敗しました");
    } finally {
      setDeletedActionId(null);
    }
  }

  // ── 削除済みの本: 完全削除（kentaのみ） ────────────────────────
  async function handleHardDelete(book: Book) {
    setConfirmHardDelete(null);
    setDeletedActionId(String(book.id));
    try {
      const { error } = await supabase
        .from("books")
        .delete()
        .eq("id", String(book.id));
      if (error) throw error;
      toast.success(`「${book.title}」を完全に削除しました`);
      await loadData();
    } catch {
      toast.error("削除に失敗しました");
    } finally {
      setDeletedActionId(null);
    }
  }

  // ── カテゴリ変更（adminのみ） ───────────────────────────────────
  async function handleSaveBookCategory() {
    if (!bookToEditCat) return;
    setSavingBookCat(true);
    try {
      const { error } = await supabase
        .from("books")
        .update({ category: editCatValue || null })
        .eq("id", String(bookToEditCat.id));
      if (error) throw error;
      toast.success(`「${bookToEditCat.title}」のカテゴリを変更しました`);
      setBookToEditCat(null);
      loadData();
    } catch {
      toast.error("カテゴリの変更に失敗しました");
    } finally {
      setSavingBookCat(false);
    }
  }

  const displayBooks = books.filter((b) => !usedBookIds.includes(String(b.id)));
  const availableCats = Array.from(
    new Set(displayBooks.map((b) => b.category).filter(Boolean) as string[])
  ).sort();
  const interestedCount = displayBooks.filter((b) => interestedBookIds.has(String(b.id))).length;
  const newBooksCount = displayBooks.filter(
    (b) => lastPastEventDate !== null && b.created_at && toJSTDate(b.created_at) > lastPastEventDate
  ).length;
  const filterOptions = [
    "すべて",
    ...(newBooksCount > 0 ? ["NEW"] : []),
    ...(interestedCount > 0 ? ["気になる"] : []),
    ...availableCats,
  ];

  const filteredBooks =
    selectedCat === "すべて"
      ? displayBooks
      : selectedCat === "NEW"
        ? displayBooks.filter(
            (b) => lastPastEventDate !== null && b.created_at && toJSTDate(b.created_at) > lastPastEventDate
          )
        : selectedCat === "気になる"
          ? displayBooks.filter((b) => interestedBookIds.has(String(b.id)))
          : displayBooks.filter((b) => b.category === selectedCat);

  const handleRefresh = useCallback(async () => {
    await loadData();
  }, [loadData]);

  if (loading) {
    return (
      <div>
        <UserHeader />
        <BooksPageSkeleton />
      </div>
    );
  }

  return (
    <PullToRefreshWrapper onRefresh={handleRefresh}>
      <UserHeader onRefresh={handleRefresh} />
      <NextEventBanner event={nextEvent} />

      {/* My nomination status */}
      {myNominationBookId && (
        <div className="mx-4 mt-3 p-3 bg-green-50 border border-green-200 rounded-xl flex items-center justify-between">
          <p className="text-sm text-green-700 font-medium">
            ✅ もうすでに1冊選んでるよ
          </p>
          <button
            onClick={handleCancelNomination}
            disabled={actionLoading === "cancel"}
            className="text-xs text-green-600 border border-green-300 rounded-full px-3 py-1 hover:bg-green-100 transition-colors disabled:opacity-50"
          >
            {actionLoading === "cancel" ? "..." : "選び直す"}
          </button>
        </div>
      )}

      {/* Add book button */}
      <div className="px-4 mt-3">
        <button
          onClick={() => setShowAddForm(!showAddForm)}
          className={cn(
            "w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-medium transition-all",
            showAddForm
              ? "bg-gray-100 text-gray-600"
              : "bg-blue-600 text-white hover:bg-blue-700 active:scale-[0.98]"
          )}
        >
          {showAddForm ? <><X size={16} /> 閉じる</> : <><Plus size={16} /> 新しい本を登録する</>}
        </button>
        <p className="text-[11px] text-gray-400 mt-2 leading-relaxed">
          💡 リストに並ぶ本は最新{ACTIVE_KEEP}冊まで。これを超えると古いものから自動的に「削除済み」へ移動します（削除済みも最新{DELETED_KEEP}冊まで保持され、古いものから完全削除）。
        </p>
      </div>

      {/* Add book form */}
      {showAddForm && (
        <div className="mx-4 mt-2 p-4 bg-white border border-gray-200 rounded-2xl shadow-sm">
          <form onSubmit={handleAddBook} className="space-y-3">
            {/* URLから自動入力 */}
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">
                出版社・書籍サイトのURL
              </label>
              <div className="flex gap-2">
                <input
                  type="url"
                  value={newUrl}
                  onChange={(e) => setNewUrl(e.target.value)}
                  placeholder="https://..."
                  className="flex-1 min-w-0 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
                <button
                  type="button"
                  onClick={handleAutoFill}
                  disabled={!newUrl.trim() || fetchingMeta}
                  className="flex-shrink-0 flex items-center gap-1.5 px-3 py-2 bg-purple-600 text-white text-xs font-medium rounded-lg hover:bg-purple-700 active:scale-[0.97] transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {fetchingMeta ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : (
                    <Wand2 size={13} />
                  )}
                  {fetchingMeta ? "取得中..." : "自動入力"}
                </button>
              </div>
              <p className="text-[11px] text-gray-400 mt-1">
                URLを貼って「自動入力」を押すとタイトル・著者名を取得します
              </p>
            </div>

            <div className="border-t border-gray-100" />

            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">* 書籍タイトル</label>
              <input type="text" value={newTitle} onChange={(e) => setNewTitle(e.target.value)}
                placeholder="タイトルを入力"
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">著者名</label>
              <input type="text" value={newAuthor} onChange={(e) => setNewAuthor(e.target.value)}
                placeholder="著者名を入力"
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent" />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-2">カテゴリー</label>
              <div className="flex flex-wrap gap-2">
                {categories.map((cat) => (
                  <button key={cat} type="button" onClick={() => setNewCat(cat)}
                    className={cn(
                      "px-3 py-1 rounded-full text-xs font-medium border transition-colors",
                      newCat === cat
                        ? "bg-blue-600 text-white border-blue-600"
                        : "bg-white text-gray-600 border-gray-200 hover:border-blue-300"
                    )}>
                    {cat}
                  </button>
                ))}
              </div>
            </div>
            <button type="submit" disabled={submittingBook}
              className="w-full py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 active:scale-[0.98] transition-all disabled:opacity-50">
              {submittingBook ? "登録中..." : "本を登録する"}
            </button>
          </form>
        </div>
      )}

      {/* Category filter pills */}
      <div className="px-4 mt-4">
        <div className="flex flex-wrap gap-2">
          {filterOptions.map((opt) => (
            <button key={opt} onClick={() => setSelectedCat(opt)}
              className={cn(
                "px-4 py-1.5 rounded-full text-xs font-medium border transition-colors",
                selectedCat === opt
                  ? opt === "気になる"
                    ? "bg-yellow-400 text-yellow-900 border-yellow-400"
                    : opt === "NEW"
                      ? "bg-rose-500 text-white border-rose-500"
                      : "bg-blue-600 text-white border-blue-600"
                  : opt === "NEW"
                    ? "bg-white text-rose-500 border-rose-200 hover:border-rose-400"
                    : "bg-white text-gray-600 border-gray-200 hover:border-blue-300"
              )}>
              {opt === "気になる" ? `🔖 ${opt}` : opt === "NEW" ? `🆕 ${opt}` : opt}
            </button>
          ))}
        </div>
      </div>

      {/* Book list */}
      <div className="px-4 mt-2 pb-4 space-y-4">
        {filteredBooks.length === 0 ? (
          <div className="text-center py-12 text-gray-400">
            <p className="text-4xl mb-3">
              {selectedCat === "気になる" ? "🔖" : selectedCat === "NEW" ? "🆕" : "📭"}
            </p>
            <p className="text-sm">
              {selectedCat === "気になる"
                ? "気になる本をブックマークしてみよう"
                : selectedCat === "NEW"
                  ? "前回以降に追加された本はありません"
                  : "該当する本がありません"}
            </p>
          </div>
        ) : (
          (() => {
            const cats = Array.from(
              new Set(filteredBooks.map((b) => b.category).filter(Boolean) as string[])
            );
            return cats.map((cat) => (
              <div key={cat}>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2 flex items-center gap-1">
                  📂 {cat}
                </h3>
                <div className="space-y-2">
                  {filteredBooks.filter((b) => b.category === cat).map((book) => {
                    const bId = String(book.id);
                    const isMyNom = bId === myNominationBookId;
                    const isOthersNom = !isMyNom && nominatedBookIds.includes(bId);
                    const hasUrl = book.url && book.url.startsWith("http");
                    const isLoading = actionLoading === bId;
                    const isInterested = interestedBookIds.has(bId);
                    const isPendingNominate = pendingNominateBook?.id === book.id;
                    const isNew = lastPastEventDate !== null &&
                      book.created_at &&
                      toJSTDate(book.created_at) > lastPastEventDate;

                    return (
                      <div key={bId}
                        className={cn(
                          "bg-white rounded-2xl border p-4 shadow-sm book-card transition-all duration-200",
                          isMyNom ? "border-green-200 bg-green-50/30" : "border-gray-100"
                        )}>
                        {/* Title + bookmark button */}
                        <div className="flex items-start gap-2 mb-3">
                          <div className="flex-1 min-w-0">
                            {isNew && (
                              <span className="inline-block text-[10px] font-black tracking-wide bg-rose-500 text-white px-1.5 py-0.5 rounded mr-1.5 align-middle leading-none">
                                NEW
                              </span>
                            )}
                            {hasUrl ? (
                              <a href={book.url!} target="_blank" rel="noopener noreferrer"
                                className="inline items-start gap-1 text-blue-600 font-bold text-base leading-snug hover:opacity-80 active:opacity-60">
                                <span>{book.title}</span>
                                <ExternalLink size={14} className="inline ml-0.5 mb-0.5 opacity-60" />
                              </a>
                            ) : (
                              <span className="font-bold text-base text-gray-900 leading-snug">{book.title}</span>
                            )}
                            {book.author && (
                              <p className="text-xs text-gray-400 mt-1">{book.author}</p>
                            )}
                            {(book.created_by || book.created_at) && (
                              <p className="text-[11px] text-gray-400 mt-1.5 flex items-center gap-x-2.5 gap-y-0.5 flex-wrap">
                                {book.created_by && (
                                  <span className="inline-flex items-center gap-1">
                                    <UserIcon size={11} className="opacity-70" />
                                    {book.created_by}
                                  </span>
                                )}
                                {book.created_at && (
                                  <span className="inline-flex items-center gap-1">
                                    <CalendarDays size={11} className="opacity-70" />
                                    {toJSTDate(book.created_at).replace(/-/g, "/")}
                                  </span>
                                )}
                              </p>
                            )}
                          </div>
                          {/* 気になるボタン */}
                          <button
                            onClick={() => toggleInterested(bId)}
                            className="flex-shrink-0 p-1.5 rounded-full hover:bg-gray-100 active:scale-90 transition-all"
                            aria-label={isInterested ? "気になるを解除" : "気になる"}
                          >
                            <Bookmark
                              size={16}
                              className={cn(
                                "transition-colors",
                                isInterested
                                  ? "fill-yellow-400 text-yellow-400"
                                  : "text-gray-300"
                              )}
                            />
                          </button>
                          {/* カテゴリ変更ボタン（kentaのみ） */}
                          {currentUser?.id === "5a639e0f-b32c-41da-ab61-56c91ddb99b3" && (
                            <button
                              onClick={() => { setBookToEditCat(book); setEditCatValue(book.category || ""); }}
                              className="flex-shrink-0 p-1.5 rounded-full hover:bg-blue-50 active:scale-90 transition-all"
                              aria-label="カテゴリ変更"
                            >
                              <Tag size={14} className="text-gray-300 hover:text-blue-400 transition-colors" />
                            </button>
                          )}
                          {/* 削除ボタン（kentaのみ） */}
                          {currentUser?.id === "5a639e0f-b32c-41da-ab61-56c91ddb99b3" && (
                            <button
                              onClick={() => setBookToDelete(book)}
                              className="flex-shrink-0 p-1.5 rounded-full hover:bg-red-50 active:scale-90 transition-all"
                              aria-label="削除"
                            >
                              <Trash2 size={14} className="text-gray-300 hover:text-red-400 transition-colors" />
                            </button>
                          )}
                        </div>

                        {/* Nomination button / inline comment form */}
                        {isMyNom ? (
                          <div className="w-full text-center py-2 bg-green-100 text-green-700 text-sm font-medium rounded-xl border border-green-200">
                            ✅ これを選んでるよ
                          </div>
                        ) : isOthersNom ? (
                          <div className="w-full text-center py-2 bg-gray-50 text-gray-400 text-sm rounded-xl border border-gray-100">
                            🙅 他の人が選んでるよ
                          </div>
                        ) : isPendingNominate ? (
                          /* インラインコメントフォーム */
                          <div className="space-y-2">
                            <textarea
                              value={nominationComment}
                              onChange={(e) => setNominationComment(e.target.value)}
                              placeholder="推薦コメント（任意）"
                              rows={2}
                              autoFocus
                              className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
                            />
                            <div className="flex gap-2">
                              <button
                                onClick={() => handleNominate(book, nominationComment)}
                                disabled={isLoading || actionLoading !== null}
                                className="flex-1 py-2 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 active:scale-[0.98] transition-all disabled:opacity-50"
                              >
                                {isLoading ? "選出中..." : "選出する"}
                              </button>
                              <button
                                onClick={() => { setPendingNominateBook(null); setNominationComment(""); }}
                                className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-xl hover:bg-gray-50 transition-colors"
                              >
                                キャンセル
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            onClick={() => {
                              if (myNominationBookId !== null || actionLoading !== null) return;
                              setPendingNominateBook(book);
                              setNominationComment("");
                            }}
                            disabled={isLoading || myNominationBookId !== null || actionLoading !== null}
                            className={cn(
                              "w-full py-2 rounded-xl text-sm font-medium transition-all active:scale-[0.98]",
                              myNominationBookId !== null
                                ? "bg-gray-100 text-gray-400 cursor-not-allowed"
                                : "bg-blue-600 text-white hover:bg-blue-700"
                            )}>
                            {isLoading ? "選出中..." : myNominationBookId !== null ? "既に選出済みです" : "これが読みたい"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ));
          })()
        )}
      </div>

      {/* 削除済みの本（一覧の一番下・全員が閲覧可能） */}
      <div className="px-4 pb-6">
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
          <button
            onClick={() => setDeletedOpen((o) => !o)}
            className="w-full flex items-center justify-between px-4 py-3 text-sm font-bold text-gray-800 hover:bg-gray-50 transition-colors"
          >
            <span>🗑️ 削除済みの本 {deletedBooks.length > 0 && <span className="text-gray-400 font-normal">（{deletedBooks.length}冊）</span>}</span>
            {deletedOpen ? <ChevronUp size={16} className="text-gray-400" /> : <ChevronDown size={16} className="text-gray-400" />}
          </button>

          {deletedOpen && (
            <div className="border-t border-gray-100 px-4 pb-4 pt-3 space-y-3">
              <p className="text-[11px] text-gray-400">
                削除済みの本は最新{DELETED_KEEP}件まで保持され、古いものから自動的に完全削除されます。
              </p>
              <input
                type="text"
                value={deletedQuery}
                onChange={(e) => setDeletedQuery(e.target.value)}
                placeholder="タイトル・著者で検索..."
                className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              {(() => {
                const q = deletedQuery.trim().toLowerCase();
                const filtered = deletedBooks.filter((b) => {
                  if (!q) return true;
                  return (
                    b.title.toLowerCase().includes(q) ||
                    (b.author ?? "").toLowerCase().includes(q)
                  );
                });
                if (filtered.length === 0) {
                  return (
                    <p className="text-sm text-gray-400 text-center py-4">
                      {q ? "該当する本が見つかりません" : "削除済みの本はありません"}
                    </p>
                  );
                }
                return (
                  <ul className="space-y-2">
                    {filtered.map((book) => {
                      const bId = String(book.id);
                      const isActing = deletedActionId === bId;
                      return (
                        <li key={bId} className="flex items-center gap-2 py-2 border-b border-gray-50 last:border-0">
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-gray-800 truncate">{book.title}</p>
                            {book.author && (
                              <p className="text-xs text-gray-400 truncate">{book.author}</p>
                            )}
                          </div>
                          <button
                            onClick={() => handleRestore(book)}
                            disabled={isActing}
                            className="flex-shrink-0 flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50 active:scale-95 transition-all disabled:opacity-50"
                          >
                            <RotateCcw size={12} />
                            復元
                          </button>
                          {currentUser?.id === ADMIN_USER_ID && (
                            <button
                              onClick={() => setConfirmHardDelete(book)}
                              disabled={isActing}
                              className="flex-shrink-0 flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-500 border border-red-200 rounded-lg hover:bg-red-50 active:scale-95 transition-all disabled:opacity-50"
                            >
                              <Trash2 size={12} />
                              完全削除
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                );
              })()}
            </div>
          )}
        </div>
      </div>

      {/* Delete confirmation modal */}
      {bookToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/40">
          <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm">
            <h3 className="font-bold text-lg text-gray-900 mb-2">本を削除しますか？</h3>
            <p className="text-sm text-gray-500 mb-6">
              「{bookToDelete.title}」をリストから削除します。<br />
              削除後もデータは保持され、復元できます。
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setBookToDelete(null)}
                className="flex-1 py-2.5 border border-gray-200 rounded-xl text-sm text-gray-600 hover:bg-gray-50 transition-colors"
              >
                キャンセル
              </button>
              <button
                onClick={() => handleDeleteBook(bookToDelete)}
                className="flex-1 py-2.5 bg-red-500 text-white rounded-xl text-sm font-medium hover:bg-red-600 active:scale-[0.98] transition-all"
              >
                削除する
              </button>
            </div>
          </div>
        </div>
      )}
      {/* カテゴリ変更モーダル（adminのみ） */}
      {bookToEditCat && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/40">
          <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm">
            <h3 className="font-bold text-lg text-gray-900 mb-1">カテゴリを変更</h3>
            <p className="text-sm text-gray-500 mb-4 truncate">「{bookToEditCat.title}」</p>
            <div className="flex flex-wrap gap-2 mb-6">
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setEditCatValue(cat)}
                  className={cn(
                    "px-3 py-1.5 rounded-full text-xs font-medium border transition-colors",
                    editCatValue === cat
                      ? "bg-blue-600 text-white border-blue-600"
                      : "bg-white text-gray-600 border-gray-200 hover:border-blue-300"
                  )}
                >
                  {cat}
                </button>
              ))}
            </div>
            <div className="flex gap-3">
              <button
                onClick={() => setBookToEditCat(null)}
                className="flex-1 py-2.5 border border-gray-200 rounded-xl text-sm text-gray-600 hover:bg-gray-50 transition-colors"
              >
                キャンセル
              </button>
              <button
                onClick={handleSaveBookCategory}
                disabled={savingBookCat}
                className="flex-1 py-2.5 bg-blue-600 text-white rounded-xl text-sm font-medium hover:bg-blue-700 active:scale-[0.98] transition-all disabled:opacity-50"
              >
                {savingBookCat ? "保存中..." : "保存"}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 完全削除確認モーダル（kentaのみ） */}
      {confirmHardDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/40">
          <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm">
            <h3 className="font-bold text-lg text-gray-900 mb-2">完全に削除しますか？</h3>
            <p className="text-sm text-gray-500 mb-6">
              「{confirmHardDelete.title}」をDBから完全に削除します。<br />
              この操作は取り消せません。
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setConfirmHardDelete(null)}
                className="flex-1 py-2.5 border border-gray-200 rounded-xl text-sm text-gray-600 hover:bg-gray-50 transition-colors"
              >
                キャンセル
              </button>
              <button
                onClick={() => handleHardDelete(confirmHardDelete)}
                className="flex-1 py-2.5 bg-red-500 text-white rounded-xl text-sm font-medium hover:bg-red-600 active:scale-[0.98] transition-all"
              >
                完全削除する
              </button>
            </div>
          </div>
        </div>
      )}
    </PullToRefreshWrapper>
  );
}
