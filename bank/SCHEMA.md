# Ngân hàng câu hỏi MIT: quy ước

Một tệp JSON cho mỗi buổi, đặt tại `bank/src/buoi1.json`, `buoi2.json`, `buoi3.json`.
`bank/build_bank.py` gộp, kiểm tra và sinh `bank.json` cho ứng dụng.

## Cấu trúc một câu hỏi

```json
{
  "id": "b1-001",
  "bai": 1,
  "topic": "rui-ro",
  "level": 1,
  "q": "Câu hỏi tiếng Việt, một ý, không viết tắt tuỳ tiện.",
  "a": ["Phương án A", "Phương án B", "Phương án C", "Phương án D"],
  "correct": 2,
  "explain": "Một đến hai câu, nêu lý do đúng và bám đúng nội dung slide.",
  "src": "Buổi 1 · slide 39",
  "tags": ["dinh-nghia"]
}
```

- `id`: bắt buộc, duy nhất toàn hệ thống, dạng `b<buổi>-<3 số>`.
- `bai`: 1, 2 hoặc 3.
- `topic`: một slug trong bảng chủ đề bên dưới, đúng của buổi đó.
- `level`: 1 = nhớ, 2 = hiểu, 3 = vận dụng tình huống.
- `a`: đúng 4 phương án, không trùng nhau, cùng độ dài tương đối.
- `correct`: chỉ số 0..3 của phương án đúng.
- `explain`: vì sao đúng, viết cho học viên đọc một mình hiểu được.
- `src`: buổi và số slide nguồn, ví dụ `Buổi 2 · slide 43`.
- `tags`: 1-3 nhãn ngắn, tuỳ chọn.

## Chủ đề

Buổi 1:
- `gioi-thieu-cong-ty`: tập đoàn, lịch sử, giá trị cốt lõi, thị trường Việt Nam.
- `lo-trinh-nghe-nghiep`: cơ hội nghề nghiệp, MDRT, chương trình MIT, quy ước lớp.
- `rui-ro`: khái niệm rủi ro, phân loại, bốn phương pháp xử lý rủi ro.
- `bao-hiem-co-ban`: định nghĩa bảo hiểm, phạm vi, loại trừ, vai trò, mục tiêu tham gia BHNT.
- `thuat-ngu`: bên mua bảo hiểm, người được bảo hiểm, người thụ hưởng, doanh nghiệp bảo hiểm, tái bảo hiểm, đồng bảo hiểm, mức miễn thường, bảo hiểm trùng.
- `nguyen-tac`: tám nguyên tắc bảo hiểm.

Buổi 2:
- `phan-loai-bh`: phân loại theo Luật KDBH, theo đối tượng, theo kỹ thuật, theo hình thức; bắt buộc và tự nguyện.
- `bhnt-san-pham`: tử kỳ, hỗn hợp, trọn đời, niên kim, hưu trí, liên kết đầu tư, các loại phí.
- `bhsk`: bảo hiểm sức khỏe, tai nạn, chi phí y tế, thương tật vĩnh viễn, loại trừ.
- `dieu-khoan-hd`: ngày cấp, ngày hiệu lực, ngày kỷ niệm, tuổi bảo hiểm, thời hạn hợp đồng, thời gian cân nhắc, thời gian chờ, bảo tức, bệnh có sẵn.

Buổi 3:
- `luat-chung`: phạm vi, đối tượng áp dụng, cơ sở dữ liệu, quản lý nhà nước, cung cấp dịch vụ trên môi trường mạng.
- `hop-dong-bh`: đặc trưng, hình thức, quyền và nghĩa vụ, hợp đồng vô hiệu, loại trừ trách nhiệm, chuyển giao, tranh chấp, thời hạn chi trả.
- `bhnt-suc-khoe-luat`: bên mua, người được bảo hiểm, người thụ hưởng, hiệu lực hợp đồng nhân thọ, hợp đồng nhóm, đóng phí.
- `doanh-nghiep-bh`: hình thức doanh nghiệp, vốn điều lệ tối thiểu, dự phòng nghiệp vụ, ký quỹ, bảo vệ người được bảo hiểm, thuê ngoài.

## Quy tắc nội dung

- Chỉ dùng dữ kiện có trong slide của buổi đó, hoặc điều luật được slide trích dẫn. Không thêm kiến thức ngoài.
- Mỗi câu kiểm tra một ý. Không hỏi mẹo, không hỏi số liệu không có trên slide.
- Phương án nhiễu phải hợp lý: lấy từ nội dung gần đúng trong deck, không tạo phương án vô lý.
- Không dùng dấu gạch ngang dài (U+2014). Không emoji.
- Không dùng từ "game", "trò chơi", "AI" trong câu hỏi hay giải thích.
- Tiếng Việt có dấu, câu hỏi kết thúc bằng dấu hỏi hoặc dấu hai chấm khi nối phương án.
- Với câu hỏi tình huống, nhân vật dùng "anh A", "chị B", số tiền ghi rõ đơn vị.
- Không sao chép nguyên văn câu hỏi trong deck nếu câu đó có hơn bốn phương án hoặc thiếu phương án; viết lại thành bốn phương án sạch nhưng giữ nguyên dữ kiện kiểm tra.
