package com.chronicle.knowledge;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.webkit.WebView;
import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

final class JournalWebCheck {
    private static final String PNG =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=";
    private static final String SECOND_PNG =
            "iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAMklEQVR4nAEnANj/AIQXuNiGseWTeeuyXQCRhUV0zSutWv1/PYgA0j6m3ZtOu6o6Vtirj0EUUWF5LDcAAAAASUVORK5CYII=";
    private final Instrumentation instrumentation;
    private WebView web;

    JournalWebCheck(Instrumentation instrumentation) { this.instrumentation = instrumentation; }

    void verify(String lab, String expectedTags) throws Exception {
        run(lab, expectedTags, null);
    }

    void run(String lab, String expectedTags, String knowledgeCase) throws Exception {
        var context = instrumentation.getTargetContext();
        if (!LibraryCheck.isIsolatedQa(context)) throw new AssertionError("requires isolated QA package");
        Activity activity = instrumentation.startActivitySync(new Intent(context,
                lab == null ? MainActivity.class : ReplicaCheckActivity.class).putExtra("lab", lab)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            instrumentation.runOnMainSync(() -> web = (WebView) ((android.view.ViewGroup)
                    ((android.view.ViewGroup) activity.findViewById(android.R.id.content)).getChildAt(0)).getChildAt(0));
            await("Boolean(document.querySelector('[data-page=journal]')?.onclick)");
            if (knowledgeCase != null) {
                if (knowledgeCase.equals("pages")) verifyPages();
                else if (knowledgeCase.startsWith("works-")) verifyWorks(knowledgeCase);
                else verifyKnowledge(knowledgeCase);
                return;
            }
            evaluate("document.querySelector('[data-page=journal]').click()");
            await("!document.querySelector('#new').disabled");
            if (lab != null) {
                verifyConflict(expectedTags);
                return;
            }
            evaluate("document.querySelector('[data-action=filter]').click(); document.querySelector('#filter-manage-tags').click()");
            evaluate("document.querySelector('#new-root-tag').click()");
            String tagName = "QA " + java.util.UUID.randomUUID();
            evaluate("(() => {const form = document.querySelector('.tag-management-form'); form.querySelector('input').value = " +
                    JSONObject.quote(tagName) + "; form.requestSubmit()})()");
            await("document.querySelector('#tag-management-selection').textContent === " + JSONObject.quote(tagName));
            evaluate("document.querySelector('#tag-management-close').click(); document.querySelector('#new').click()");
            await("Boolean(document.querySelector('.journal-editor .tiptap'))");
            evaluate("""
                    (() => {
                      const body = document.querySelector('.journal-editor .tiptap');
                      body.focus();
                      document.execCommand('insertText', false, 'QA journal body');
                      document.querySelector('.journal-draft input[type=date]').value = '1996-02-29';
                      const tag = [...document.querySelectorAll('.journal-tag-choices label')].find(label => label.textContent.trim() === NAME);
                      tag.querySelector('input').checked = true;
                    })()
                    """.replace("NAME", JSONObject.quote(tagName)));
            addImage(PNG);
            await("document.querySelector('.journal-editor .tiptap img')?.naturalWidth === 1");
            evaluate("document.querySelector('#save').click()");
            await("!document.querySelector('.journal-reader').hidden && document.querySelector('.journal-reader img')?.naturalWidth === 1");
            evaluate("document.querySelector('#edit').click()");
            await("!document.querySelector('.journal-draft').hidden && document.querySelector('.journal-editor img')?.naturalWidth === 1");
            evaluate("(() => {const body = document.querySelector('.journal-editor .tiptap'); body.focus(); " +
                    "getSelection().collapse(body, body.childNodes.length); " +
                    "document.execCommand('insertParagraph'); document.execCommand('insertText', false, 'Additional QA text')})()");
            await("document.querySelector('.journal-editor .tiptap').textContent.includes('Additional QA text')");
            addImage(SECOND_PNG);
            await("[...document.querySelectorAll('.journal-editor .tiptap img')].some(image => image.naturalWidth === 3)");
            evaluate("document.querySelector('#save').click()");
            await("!document.querySelector('.journal-reader').hidden && document.querySelectorAll('.journal-reader img').length === 2");
            await("JSON.parse(Chronicle.request('journalBegin', JSON.stringify({id:'invalid'}))).ok === false");
            evaluate("window.confirm = () => true; document.querySelector('#remove').click()");
            await("!document.querySelector('.journal-list').hidden && !document.querySelector('.journal-results').textContent.includes('QA journal body')");
        } finally {
            instrumentation.runOnMainSync(activity::finish);
        }
    }

    private void verifyWorks(String operation) throws Exception {
        evaluate("window.q=s=>document.querySelector(s); window.confirm=message=>{window.promptText=message;return true}");
        await("!q('#new').hidden && Boolean(q('#work-list button'))");
        if (operation.equals("works-web-create")) {
            evaluate("q('#new').click();q('#work-form [name=title]').value='New work';q('#work-form [name=type]').value='漫画';q('#work-targets input[type=checkbox]').click();q('#work-save').click()");
            await("q('#work-title').textContent==='New work'");
            evaluate("q('#work-write').click()");
            await("Boolean(q('#work-editor .tiptap'))");
            addImage(SECOND_PNG, "#work-writing");
            await("Boolean(q('#work-editor img[name]'))");
        } else {
            evaluate("[...document.querySelectorAll('#work-list button')].find(b=>/合成跨纪元|Phone work|Desktop work/.test(b.textContent)).click()");
            await("!q('#work-reader').hidden");
            switch (operation) {
                case "works-web-edit" -> {
                    evaluate("q('#work-edit').click();q('#work-form [name=title]').value='Phone work';q('#work-form [name=type]').value='动漫';q('#work-targets input:checked').click();q('#work-save').click()");
                    await("q('#work-title').textContent==='Phone work'");
                    evaluate("q('#work-write').click()");
                    await("q('#work-editor img[name]')?.naturalWidth>0");
                    evaluate("const body=q('#work-editor .tiptap');body.focus();getSelection().collapse(body,body.childNodes.length);" +
                            "document.execCommand('insertParagraph');document.execCommand('insertText',false,'Work addition')");
                    await("q('#work-editor .tiptap').textContent.includes('Work addition')");
                    addImage(SECOND_PNG, "#work-writing");
                    await("q('#work-editor .tiptap').textContent.includes('Work addition') && document.querySelectorAll('#work-editor img[name]').length===2");
                }
                case "works-web-confirm" -> {
                    evaluate("q('#work-write').click();q('#work-save').click()");
                    await("q('#work-error').textContent.includes('核对') && q('#work-review').textContent.includes('Desktop work')");
                    evaluate("q('#work-review').open=true");
                    await("q('#work-review img')?.naturalWidth>0 && q('#work-editor .tiptap').textContent.includes('Work addition')");
                    evaluate("q('#work-confirm').click()");
                }
                case "works-web-unwrite" -> {
                    evaluate("q('#work-unwrite').click()");
                    await("q('#work-note').textContent==='' && q('#work-status').textContent.includes('笔记待删除')");
                    return;
                }
                case "works-web-delete" -> {
                    evaluate("q('#work-remove').click()");
                    await("window.promptText?.includes('1 处专题引用') && q('#work-remove').textContent==='撤销删除'");
                    return;
                }
                default -> throw new AssertionError(operation);
            }
        }
        evaluate("q('#work-save').click()");
        await("!q('#work-dialog').open && q('#work-status').textContent==='待同步' && q('#work-note img')?.naturalWidth>0");
    }

    private void verifyKnowledge(String operation) throws Exception {
        evaluate("window.q = selector => document.querySelector(selector)");
        if (operation.equals("knowledge-web-order")) {
            verifyKnowledgeOrder();
            return;
        }
        evaluate("q('[data-page=catalog]').click()");
        await("Boolean(q('#notes button'))");
        if (operation.equals("knowledge-web-edit")) {
            evaluate("q('#knowledge-filter').click(); q('#filter-manage-tags').click(); q('#new-root-tag').click()");
            evaluate("q('.tag-management-form input').value='QA knowledge'; q('.tag-management-form').requestSubmit()");
            await("q('#tag-management-selection').textContent === 'QA knowledge'");
            evaluate("q('#tag-management-close').click(); q('#search').value='可搜索'; q('#search').dispatchEvent(new Event('input'))");
            await("q('#notes').textContent.includes('合成专题')");
        }
        if (operation.equals("knowledge-web-delete")) {
            evaluate("[...document.querySelectorAll('#notes button')].find(b=>b.textContent.includes('Title only')).click()");
        } else evaluate("q('#notes button').click()");
        await("!q('#reader').hidden && !q('#reader-actions').hidden");
        if (operation.equals("knowledge-web-delete")) {
            evaluate("window.confirm = message => {window.promptText=message; return true}; q('#remove').click()");
            await("q('#reader').hidden && Boolean(window.promptText)");
            return;
        }
        evaluate("q('#edit').click()");
        await("Boolean(q('#editor .tiptap')) && q('#editor img')?.naturalWidth > 0");
        switch (operation) {
            case "knowledge-web-edit" -> {
                evaluate("window.md=[...document.querySelectorAll('#draft-tools button')].find(b=>b.textContent==='Markdown 源码'); md.click()");
                await("!q('#editor .rich-source').hidden && q('#editor .rich-source').value.includes('可搜索')");
                evaluate("window.confirm=()=>true; window.sourceQA=q('#editor .rich-source').value; q('#editor .rich-source').value='  '; q('#save').click()");
                await("!q('#draft').hidden && q('#status').textContent.includes('请填写知识正文')");
                evaluate("q('#editor .rich-source').value=sourceQA; md.click(); q('#title').value='Phone edit'; q('#draft .draft-tag-button').click()");
                await("q('#draft .draft-tags').open && !q('#draft .draft-tags :is(select, textarea, input:not([type=checkbox]))') && " +
                        "document.querySelectorAll('#draft .draft-tags button').length===2");
                evaluate("q('#tags input:checked').click(); q('#draft .draft-tags header button:first-child').click()");
                await("q('#draft .draft-tag-button').textContent.includes('合成子级')");
                evaluate("q('#draft .draft-tag-button').click()");
                evaluate("[...document.querySelectorAll('#tags label')].find(row => row.textContent.includes('QA knowledge')).click()");
                evaluate("q('#draft .draft-tags header button:last-child').click()");
                evaluate("(() => {const body=q('#editor .tiptap');body.focus();getSelection().collapse(body,body.childNodes.length);" +
                        "document.execCommand('insertParagraph'); document.execCommand('insertText',false,'Phone addition')})()");
                await("q('#editor .tiptap').textContent.includes('Phone addition')");
                addImage(SECOND_PNG, "#draft");
                await("q('#editor .tiptap').textContent.includes('Phone addition') && document.querySelectorAll('#editor .tiptap img[name]').length===2");
            }
            case "knowledge-web-title" -> evaluate("q('#title').value='Title only'");
            case "knowledge-web-confirm" -> {
                evaluate("q('#review-knowledge').click()");
                await("!q('#knowledge-version').hidden && q('#knowledge-version h3').textContent==='Desktop edit' && " +
                        "q('#knowledge-version .meta').textContent.includes('合成上级') && q('#knowledge-version img')?.naturalWidth>0");
                evaluate("q('#save').click()");
                await("!q('#draft').hidden && q('#knowledge-review-status').textContent.includes('请先查看')");
                evaluate("q('#confirm-knowledge').click()");
            }
            default -> throw new AssertionError(operation);
        }
        evaluate("q('#save').click()");
        await("!q('#reader').hidden && q('#read-queue').textContent==='待同步'");
    }

    private void verifyKnowledgeOrder() throws Exception {
        evaluate("""
                window.requestQA = (op, input={}) => JSON.parse(Chronicle.request(op,JSON.stringify(input)));
                window.childQA = requestQA('list').value.tags.find(t=>t.name==='合成子级');
                window.deletedQA = requestQA('knowledgeTag',{id:childQA.id,action:'delete',deleted:true});
                q('[data-page=catalog]').click();
                window.cardQA = title => [...document.querySelectorAll('#notes button')].find(b=>b.textContent.includes(title));
                """);
        await("deletedQA.ok && cardQA('Title only').textContent.includes('合成上级')");
        evaluate("cardQA('Title only').click()");
        await("q('#read-tags').textContent==='合成上级'");
        evaluate("q('#edit').click()");
        await("q('#tags input:checked')?.parentElement.textContent.trim()==='合成上级'");
        evaluate("q('#title').value='Needs sync'; q('#save').click()");
        await("!q('#draft').hidden && q('#status').textContent.includes('先同步标签')");
        evaluate("window.confirm=()=>true; q('#cancel').click(); q('#read-title').click()");
        await("!q('#catalog').hidden && cardQA('Synthetic outbox').textContent.includes('合成上级')");
        evaluate("cardQA('Synthetic outbox').click()");
        await("q('#read-tags').textContent==='合成上级'");
        evaluate("q('#edit').click()");
        await("q('#tags input:checked')?.parentElement.textContent.trim()==='合成上级'");
        evaluate("q('#title').value='Retitled draft'; q('#save').click()");
        await("!q('#reader').hidden && q('#read-title').textContent==='Retitled draft'");
    }

    private void verifyConflict(String expectedTags) throws Exception {
        await("document.querySelector('.journal-results').textContent.includes('Edited offline')");
        evaluate("[...document.querySelectorAll('.journal-results button')].find(b => b.textContent.includes('Edited offline')).click()");
        await("!document.querySelector('.journal-reader').hidden");
        evaluate("document.querySelector('#edit').click()");
        await("!document.querySelector('.journal-draft').hidden && !document.querySelector('.journal-conflict').hidden");
        evaluate("document.querySelector('[data-action=review-version]').click()");
        await("!document.querySelector('.journal-conflict-version').hidden");
        await("document.querySelector('.journal-conflict-version h3').textContent === 'Desktop revision'");
        await("document.querySelector('.journal-conflict-version .meta').textContent === '1988-02-29'");
        await("document.querySelector('.review-tags').textContent === " + JSONObject.quote("电脑端标签：" + expectedTags));
        await("document.querySelector('.journal-conflict-version img')?.naturalWidth > 0");
        evaluate("document.querySelector('#save').click()");
        await("document.querySelector('.journal-conflict-status').textContent.includes('请先查看并确认') && !document.querySelector('.journal-draft').hidden");
        evaluate("document.querySelector('[data-action=confirm-version]').click(); document.querySelector('#save').click()");
        await("!document.querySelector('.journal-reader').hidden && document.querySelector('.journal-reader h2').textContent === 'Edited offline'");
    }

    private void verifyPages() throws Exception {
        evaluate("window.q=s=>document.querySelector(s); window.n=s=>document.querySelectorAll(s).length");
        for (boolean journal : new boolean[]{false, true}) {
            String page = journal ? "journal" : "catalog";
            String rows = journal ? ".journal-results li" : "#notes li";
            String search = journal ? ".journal-list input[type=search]" : "#search";
            evaluate("q('[data-page=" + page + "]').click()");
            await("n('" + rows + "')===40 && q('" + rows + "').textContent.includes('河岸')");
            evaluate("q('#content').scrollTop=q('#content').scrollHeight");
            await("n('" + rows + "')===80");
            evaluate("window.untouched=q('" + rows + "'); document.querySelectorAll('" + rows + " button')[58].click()");
            String reader = journal ? ".journal-reader" : "#reader";
            await("!q('" + reader + "').hidden");
            evaluate("q('#edit').click()");
            String title = journal ? ".journal-draft input[name=title]" : "#title";
            await("q('" + title + "').value==='合成记录 58'");
            evaluate("q('" + title + "').value='深页已改'; q('#save').click()");
            await("!q('" + reader + "').hidden && q('" + reader + "').textContent.includes('深页已改')");
            evaluate("window.chronicleBack()");
            await("n('" + rows + "')===80 && untouched===q('" + rows + "') && " +
                    "document.querySelectorAll('" + rows + "')[58].textContent.includes('深页已改')");

            evaluate("window.searchQA=q('" + search + "'); searchQA.value='读书 深页孤证 panama'; " +
                    "searchQA.dispatchEvent(new Event('input'))");
            await("n('" + rows + "')===1 && q('" + rows + "').textContent.includes('合成记录 999')");
            evaluate("q('" + rows + " button').click()");
            await("q('" + (journal ? ".journal-reader" : "#reader") + "').textContent.includes('深页孤证')");
            evaluate("window.chronicleBack(); searchQA.value=''; searchQA.dispatchEvent(new Event('input'))");
            await("n('" + rows + "')===40");
        }
    }

    private void addImage(String encoded) throws Exception { addImage(encoded, ".journal-draft"); }

    private void addImage(String encoded, String selector) throws Exception {
        evaluate("""
                (() => {
                  const image = new File([Uint8Array.from(atob(BYTES), char => char.charCodeAt(0))], 'test.png', {type:'image/png'});
                  const selection = new DataTransfer();
                  selection.items.add(image);
                  const field = document.querySelector('.journal-draft input[accept^="image/"]');
                  field.files = selection.files;
                  field.dispatchEvent(new Event('change'));
                })()
                """.replace(".journal-draft", selector).replace("BYTES", JSONObject.quote(encoded)));
    }

    private String evaluate(String script) throws Exception {
        var result = new AtomicReference<String>();
        var done = new CountDownLatch(1);
        instrumentation.runOnMainSync(() -> web.evaluateJavascript(script, value -> {
            result.set(value);
            done.countDown();
        }));
        if (!done.await(5, TimeUnit.SECONDS)) throw new AssertionError("WebView evaluation timed out");
        return result.get();
    }

    private void await(String condition) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 7000;
        do {
            if ("true".equals(evaluate(condition))) return;
            Thread.sleep(100);
        } while (android.os.SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("WebView condition failed: " + condition + " / " +
                evaluate("JSON.stringify({error:document.querySelector('#status')?.textContent,work:document.querySelector('#work-error')?.textContent,status:document.querySelector('.journal-status')?.textContent, " +
                        "editor:document.querySelector('#editor .tiptap, #work-editor .tiptap, .journal-editor .tiptap')?.innerHTML})"));
    }
}
