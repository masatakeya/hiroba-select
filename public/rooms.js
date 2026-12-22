// 部屋の作成・複製で共通に使う処理（トップと投票画面の両方から読み込む）

// 作った部屋の講師の鍵を、このブラウザに保存する
function rememberRoom({ id, adminKey, title }) {
  try {
    localStorage.setItem("admin:" + id, adminKey);
    const list = JSON.parse(localStorage.getItem("myPolls") || "[]");
    list.unshift({ id, title, createdAt: Date.now() });
    localStorage.setItem("myPolls", JSON.stringify(list.slice(0, 30)));
  } catch { /* 保存できない環境では講師機能なしで続行 */ }
}

// 名前をたずねて部屋を複製し、新しい部屋へ移る。button は処理中に押せなくする
async function duplicateRoom(id, title, adminKey, button) {
  const suffix = " のコピー";
  const name = prompt(
    "新しい部屋の名前を入れてください。\n問いと選択肢を引き継ぎます。票は引き継ぎません。",
    title.slice(0, 80 - suffix.length) + suffix,
  );
  if (name === null) return;
  button.disabled = true;
  try {
    const res = await fetch(`/api/polls/${id}/duplicate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
      body: JSON.stringify({ title: name }),
    });
    if (!res.ok) throw new Error(res.status);
    const room = await res.json();
    rememberRoom(room);
    location.href = "/v/" + room.id;
  } catch (err) {
    alert(err.message === "404"
      ? "元の部屋が見つかりません。保存期間（30日）が過ぎて削除された可能性があります。"
      : "部屋を複製できませんでした。時間をおいて再度お試しください。");
    button.disabled = false;
  }
}
