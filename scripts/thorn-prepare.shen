\\ Export a trusted problem with one trailing query. Its setup runs only here.
(define thorn.prepare.sequence
  [] -> true
  [Form | Rest] -> [do Form (thorn.prepare.sequence Rest)])

\\ running-F resolves predicates by name. Build ordinary KL closures for
\\ those names so the saved module needs no eval-kl to install them.
(define thorn.prepare.register
  F -> (let N (arity F)
         (if (> N 0)
             [shen.update-lambda-table/precompiled F N [freeze (shen.lambda-function [F] N)] true]
             (error "missing THORN database predicate ~A" F))))

(define thorn.prepare.problem
  Source Target ->
    (let Forms (reverse (read-file Source))
         Query (hd Forms)
         _ (if (and (cons? Query) (= <-kb (hd Query)) (= 2 (length Query)))
               ok (error "expected one trailing <-kb query"))
         _ (shen.load-help false (reverse (tl Forms)))
         _ (set thorn.*time-allowed* 1000000)
         _ (set *maximum-print-sequence-size* 1000000)
         Globals [thorn.*depth* thorn.*time-allowed* thorn.*rewrite?* thorn.*complexity*
                  thorn.*Horn?* thorn.*predicates* shen.*gensym*]
         Restore (map (/. Name [set Name (shen.rcons_form (value Name))]) Globals)
         Register (map (fn thorn.prepare.register) (value thorn.*predicates*))
         Init [defun thorn.prepared.init []
                [do [thorn.boot-streams] [do [shen.initialise-environment]
                  [do [shen.initialise-lambda-forms]
                    (thorn.prepare.sequence (append Register Restore))]]]]
         Main [defun thorn.prepared.query [] (shen.shen->kl-h Query)]
         Helpers [thorn.prepare.problem thorn.prepare.sequence thorn.prepare.register]
         Defuns (map (fn ps) (remove-if (/. Name (element? Name Helpers)) (value shen.*userdefs*)))
      (shen.write-kl (append Defuns [Init Main]) (open Target out))))
