# English mode: hướng dẫn sử dụng

Mode **English** giúp làm bài tập và bài thi tiếng Anh (IELTS, TOEIC, TOEFL, VSTEP, Cambridge…):
Reading, Writing và ngữ pháp từ ảnh chụp màn hình, Listening từ audio của máy cộng ảnh chụp câu hỏi,
Speaking chạy như bình thường.

## Chạy và tắt app

Trong terminal, ở thư mục repo:

```
npm run natively:bg      # chạy ngầm, đóng terminal app vẫn chạy
npm run natively:quit    # tắt app đúng cách (như icon khay → Quit)
npm run natively:quit -- --force   # tắt cưỡng bức nếu 15 giây chưa tắt
```

## Bật mode

Mode **English** đã có sẵn trong **Features → Modes** (app tự thêm một lần khi khởi động).
Bấm **Activate** để dùng. Nếu đã xoá, tạo lại bằng template *English — tests & exercises*.

Ô **Custom instructions** của mode nên ghi:

- loại bài thi và trình độ, ví dụ `IELTS Academic, target band 7`
- ngôn ngữ giải thích, ví dụ `Explain in Vietnamese` (mặc định: đáp án và giải thích bằng tiếng Anh)
- vài thông tin cá nhân cho phần Speaking (quê, nghề, sở thích)

## Phím tắt

| Phím | Việc |
|---|---|
| **Ctrl+Shift+Enter** | Chụp màn hình và trả lời ngay |
| **Ctrl+H**, rồi **Ctrl+Enter** | Chụp nhiều ảnh (bài dài nhiều trang), rồi trả lời |
| **Ctrl+Shift+H** | Chụp một vùng màn hình |
| **Ctrl+Alt+L** | Bật / tắt Listening (giống bấm chip 🎧 trên overlay) |
| **Ctrl+Shift+Space** | Gõ vào ô chat mà không cần bấm chuột |

Khi English mode đang bật, overlay có chip **🎧 Speaking / Listening** ở đầu hàng nút.

## Từng phần

**Reading / ngữ pháp / từ vựng**: chụp phần bài đọc và câu hỏi. Kết quả là đáp án từng câu
(`1. B (…)`) kèm một dòng trích dẫn làm bằng chứng. Bài đọc dài thì chụp nhiều ảnh (Ctrl+H) rồi Ctrl+Enter.

**Writing**: chụp đề. Kết quả là bài viết hoàn chỉnh, đủ số từ yêu cầu, có ghi số từ ở cuối.

**Listening**:

1. Bấm **Start Natively** để bắt đầu session; app chỉ ghi audio của máy khi đang có session.
2. Khi bài nghe bắt đầu, bật chip sang **Listening** (hoặc Ctrl+Alt+L). Từ lúc này app không tự trả lời nữa,
   vì bài nghe có rất nhiều câu hỏi.
3. Nghe xong một phần thì chụp phần câu hỏi (Ctrl+Shift+Enter). AI dùng toàn bộ lời thoại nghe được từ lúc bật
   Listening, cộng với ảnh câu hỏi.
4. Câu nào audio chưa phát tới thì có ghi "(not heard yet)". Chụp lại khi audio phát xong để có đủ đáp án.
5. Sang phần nghe mới: tắt rồi bật lại Listening để bắt đầu một mốc mới.

Nếu quên bật Listening, khi chụp ở English mode app vẫn dùng audio của 10 phút gần nhất.

**Speaking**: để chip ở **Speaking**. Giám khảo hỏi (qua loa máy tính) thì app tự gợi ý câu trả lời
ở ngôi thứ nhất, văn nói tự nhiên. Độ dài theo dạng câu hỏi: Part 1 ngắn, Part 2 khoảng 1,5–2 phút, Part 3 có lý do và ví dụ.

## Ô chat

Gõ thẳng vào ô chat ở dưới overlay, có hoặc không kèm ảnh chụp:

- dán hoặc gõ một bài tập: `She ___ to school every day. (a) go (b) goes (c) going`
- hỏi lại về đáp án: `Giải thích giúp mình vì sao câu 4 là NOT GIVEN?` (hỏi tiếng Việt thì trả lời tiếng Việt)
- sửa bài viết: `make the essay shorter`, `use simpler words`
- kèm ảnh: `chỉ làm câu 4`, `check my answers`
- gõ câu hỏi Speaking: `Part 2: Describe a place you like to visit`

Chat cũng thấy lời thoại bài nghe, nên có thể hỏi `câu 3 nghe thấy ở đoạn nào?`.

## Lưu ý

- Audio lấy từ loa máy tính. Nếu bài nghe phát qua thiết bị khác (tai nghe Bluetooth riêng, thiết bị ảo như
  DeskIn / NVIDIA Broadcast), kiểm tra app có nhận được lời thoại (dòng transcript chạy trên overlay).
- Nhận dạng giọng nói có thể sai tên riêng và con số; AI tự sửa dựa trên câu hỏi, nhưng nên xem lại đáp án điền từ.
