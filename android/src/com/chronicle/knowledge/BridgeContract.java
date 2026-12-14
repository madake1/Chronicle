package com.chronicle.knowledge;

import org.json.JSONArray;
import org.json.JSONObject;

final class BridgeContract {
    private static final String UUID = "[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}";
    private static final String REVISION = "[a-f0-9]{64}";
    private static final String ID = "[a-zA-Z0-9_-]{1,100}";

    private BridgeContract() {}

    static JSONObject parse(String operation, String payload) throws Exception {
        JSONObject input = new JSONObject(payload);
        switch (operation) {
            case "journalTag" -> {
                boolean noId = input.isNull("id") || "".equals(input.opt("id"));
                boolean deleted = input.optBoolean("deleted");
                String action = input.has("action") ? input.optString("action") :
                        deleted ? "delete" : noId ? "create" : "update";
                switch (action) {
                    case "create" -> {
                        check(noId && !deleted, "新建标签不能指定标识");
                        input.put("id", JSONObject.NULL);
                    }
                    case "update", "delete" -> {
                        token(input, "id", UUID, false);
                        check(action.equals("delete") == deleted, "手记标签操作无效");
                    }
                    default -> throw new Library.UserError("手记标签操作无效");
                }
                if (input.has("parentId")) token(input, "parentId", UUID, true);
                if (input.has("name")) string(input, "name");
            }
            case "journalGet", "journalReview", "journalBegin" -> token(input, "id", UUID, false);
            case "journalSave" -> {
                token(input, "id", UUID, false);
                token(input, "revision", REVISION + "|" + UUID, true);
                if (input.has("confirmedRevision")) token(input, "confirmedRevision", REVISION, false);
                string(input, "date");
                document(input);
            }
            case "journalDelete" -> {
                token(input, "id", UUID, false);
                token(input, "revision", REVISION + "|" + UUID, false);
                string(input, "date");
                string(input, "title");
            }
            case "journalUpload", "outboxUpload", "upload" -> {
                token(input, "id", operation.equals("upload") ? ID : UUID, false);
                string(input, "mime");
                string(input, "data");
            }
            case "journalDiscard", "outboxDiscard", "discard" -> {
                token(input, "id", operation.equals("discard") ? ID : UUID, false);
                token(input, "name", Library.IMAGE_NAME, false);
            }
            case "outboxBegin", "outboxDelete" -> token(input, "id", UUID, false);
            case "outboxSave", "save" -> {
                token(input, "id", operation.equals("save") ? ID : UUID, false);
                if (operation.equals("save")) token(input, "revision", REVISION, true);
                document(input);
            }
            case "get", "workNote", "delete" -> token(input, "id", ID, false);
            case "syncNext", "importNext" -> string(input, "after");
            default -> { }
        }
        return input;
    }

    private static void document(JSONObject input) throws Exception {
        string(input, "title");
        check(input.opt("tagIds") instanceof JSONArray && input.opt("document") instanceof JSONObject,
                "正文或标签格式无效");
    }

    private static void token(JSONObject input, String field, String pattern, boolean nullable) throws Exception {
        if (nullable && input.has(field) && input.isNull(field)) return;
        check(input.opt(field) instanceof String value && value.matches(pattern), "标识或修订值无效：" + field);
    }

    private static void string(JSONObject input, String field) throws Exception {
        check(input.opt(field) instanceof String, "字段格式无效：" + field);
    }

    private static void check(boolean valid, String message) throws Library.UserError {
        if (!valid) throw new Library.UserError(message);
    }
}
